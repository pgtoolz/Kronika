import { registry } from "kronika:registry"
import type { DataRow, HourData, Point } from "./api"
import { buildMetricSamples } from "./chart"
import type { EntityColumn } from "./entity-table"
import { asNumber, rawText, value } from "./model"
import type { ChartPoint } from "./series-chart"
import type { MetricSpec, RegistryColumn } from "./system-catalog"

export function counterRatioPoints(rows: readonly DataRow[], numerator: string, denominator: string): readonly ChartPoint[] {
  const top = exactCounterRatePoints(rows, numerator, 1)
  const bottom = new Map(exactCounterRatePoints(rows, denominator, 1).map((point) => [point.timestamp, point.value]))
  return top.map((point) => { const divisor = bottom.get(point.timestamp); return { ...point, value: point.value === null || divisor === undefined || divisor === null || divisor <= 0 ? null : point.value / divisor * 100 } })
}

export function physicalField(column: EntityColumn, typeId: string): string {
  if (typeof column.physicalField === "string") return column.physicalField
  return column.physicalField?.[typeId] ?? column.field
}

export function normalizedMetricLanes(spec: MetricSpec): readonly (readonly [string, (value: number) => number])[] {
  const mapping: Readonly<Record<string, readonly (readonly [string, (value: number) => number])[]>> = {
    cpu_busy: [["cpu_busy", (number) => number]],
    cpu_stall: [["cpu_stall", (number) => number]],
    disk_busy: [["disk_busy", (number) => number]],
    disk_queue: [["disk_queue", (number) => number]],
    memory: [["memory", (number) => number]],
    mem_swap: [["mem_swap", (number) => number]],
    net_drop: [["net_drop", (number) => number]],
    network_rx: [["net_rx", (number) => number], ["net_tx", (number) => number]],
    network_errors: [["net_errors", (number) => number]],
    oom_kill: [["mem_oom", (number) => number]],
  }
  return mapping[spec.id] ?? []
}

export function secondMetricLane(spec: MetricSpec): string | null {
  return spec.id === "network_rx" ? "net_tx" : null
}

export const INVENTORY_METRIC_IDS: ReadonlySet<string> = new Set([
  "cpu_capacity",
  "device_count",
  "filesystem_count",
  "interface_count",
])

export function sumStored(row: DataRow, fields: readonly string[]): number | null | undefined {
  let total = 0
  for (const field of fields) {
    const stored = storedNumber(row, field)
    if (stored === undefined || stored === null) return stored
    total += stored
  }
  return total
}

export function difference(row: DataRow, totalField: string, parts: readonly string[]): number | null | undefined {
  const total = storedNumber(row, totalField)
  const used = sumStored(row, parts)
  if (total === undefined || used === undefined) return undefined
  if (total === null || used === null || total < used) return null
  return total - used
}

export function differencePoints(rows: readonly DataRow[], total: string, parts: readonly string[]): readonly ChartPoint[] {
  return buildMetricSamples(rows, (row) => difference(row, total, parts))
}

function exactInteger(row: DataRow, field: string): bigint | null {
  const stored = rawText(value(row, field))
  return stored !== null && /^-?\d+$/.test(stored) ? BigInt(stored) : null
}

export function exactCounterRatePoints(rows: readonly DataRow[], field: string, scale: number): readonly ChartPoint[] {
  return exactDeltaPoints(rows, [field], ([delta], elapsed) => Number(delta!) * scale * 1_000_000 / elapsed)
}

export function gaugePercentPoints(rows: readonly DataRow[], numerator: string, denominator: string): readonly ChartPoint[] {
  return buildMetricSamples(rows, (row) => {
    const result = ratio(row, numerator, denominator)
    return result === null ? null : result * 100
  })
}

export function latencyPoints(rows: readonly DataRow[], operations: string, duration: string): readonly ChartPoint[] {
  return exactDeltaPoints(rows, [operations, duration], ([count, time]) => count! === 0n ? null : Number(time!) / Number(count!))
}

export function cgroupCpuPoints(rows: readonly DataRow[], field: string): readonly ChartPoint[] {
  return exactDeltaPoints(rows, [field], ([delta], elapsed) => Number(delta!) / elapsed)
}

export function cgroupOtherCpuPoints(rows: readonly DataRow[]): readonly ChartPoint[] {
  return exactDeltaPoints(rows, ["usage_usec", "user_usec", "system_usec"], ([usage, user, system], elapsed) => {
    const other = usage! - user! - system!
    return other < 0n ? null : Number(other) / elapsed
  })
}

export function exactDeltaPoints(rows: readonly DataRow[], fields: readonly string[], output: (deltas: readonly bigint[], elapsedUsec: number) => number | null): readonly ChartPoint[] {
  let previous: { readonly at: number; readonly values: readonly bigint[] } | null = null
  return rows.slice().sort((left, right) => left.timestamp - right.timestamp || left.segmentId.localeCompare(right.segmentId)).map((row) => {
    if (row.breakBefore === true) previous = null
    const values = fields.map((field) => exactInteger(row, field))
    const elapsed = previous === null ? 0 : row.timestamp - previous.at
    const deltas = previous === null || values.some((stored) => stored === null)
      ? null : values.map((stored, index) => stored! - previous!.values[index]!)
    previous = values.every((stored): stored is bigint => stored !== null) ? { at: row.timestamp, values } : null
    const reading = deltas === null || elapsed <= 0 || deltas.some((delta) => delta < 0n) ? null : output(deltas, elapsed)
    return { segmentId: row.segmentId, timestamp: row.timestamp, value: reading !== null && Number.isFinite(reading) ? reading : null }
  })
}

export function storedNumber(row: DataRow, field: string): number | null | undefined {
  return Object.hasOwn(row.values, field) ? asNumber(value(row, field)) : undefined
}

export function cumulativeRate(points: readonly ChartPoint[]): readonly ChartPoint[] {
  let previous: { readonly timestamp: number; readonly value: number } | null = null
  return points.slice().sort((left, right) => left.timestamp - right.timestamp || left.segmentId.localeCompare(right.segmentId)).map((point) => {
    if (point.value === null) {
      previous = null
      return point
    }
    const seconds = previous === null ? 0 : (point.timestamp - previous.timestamp) / 1_000_000
    const delta = previous === null ? -1 : point.value - previous.value
    previous = { timestamp: point.timestamp, value: point.value }
    return { ...point, value: seconds > 0 && delta >= 0 ? delta / seconds : null }
  })
}

export function metricClass(spec: MetricSpec): RegistryColumn["class"] | null {
  if (spec.section === undefined || spec.field === undefined) return null
  // Normalized os_* series are already rates.
  if ((spec.series ?? "").startsWith("os_")) return "gauge"
  return registry.flatMap((layout) => layout.logicalName === spec.section ? layout.columnMetadata ?? [] : [])
    .find(({ name }) => name === spec.field)?.class ?? null
}

export function registryColumn(typeId: string, field: string): RegistryColumn | null {
  return registry.find((layout) => layout.typeId === typeId)?.columnMetadata?.find(({ name }) => name === field) ?? null
}

export function scaled(row: DataRow, field: string, scale: number): number | null {
  const stored = storedNumber(row, field)
  return stored === undefined || stored === null || !Number.isFinite(stored) ? null : stored * scale
}

export function ratio(row: DataRow, numerator: string, denominator: string): number | null {
  const top = storedNumber(row, numerator)
  const bottom = storedNumber(row, denominator)
  return top === undefined || top === null || bottom === undefined || bottom === null || bottom <= 0 ? null : top / bottom
}

export function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)]
}

export function sectionRows(data: HourData, section: string): readonly DataRow[] {
  if (section === "health") return data.health
  if (section === "os_loadavg") return data.load
  if (section === "os_meminfo") return data.memory
  if (section === "os_psi") return data.pressure
  return data.sections[section] ?? []
}

export function point(source: Point): ChartPoint { return source }
