import { registry } from "kronika:registry"
import { loadSeries, type DataRow } from "./api"
import { buildMetricSamples } from "./chart"
import type { EntityColumn } from "./entity-table"
import { useHistoryRequest, type HistoryState } from "./history-request"
import { asNumber, rawText, snapshot, value } from "./model"
import { activityDurationHistory, activityDurationSource } from "./postgres-activity"
import { chartPointValue } from "./postgres-columns"
import {
  intervalMetric,
  PG_STORE_PLANS_TYPE_IDS,
  physicalField,
  postgresHistory,
  postgresIdentity,
  unique,
  type PostgresSemanticField,
} from "./postgres-metrics"
import type { ChartPoint } from "./series-chart"

export function postgresMetricHistory(rows: readonly DataRow[], column: EntityColumn, cumulative: boolean): readonly ChartPoint[] {
  const owned = rows.filter((row) => Object.hasOwn(row.values, column.field))
    .slice().sort((left, right) => left.timestamp - right.timestamp || left.ordinal.localeCompare(right.ordinal))
  if (!cumulative) return buildMetricSamples(owned, (row) => chartPointValue(value(row, column.field), column))
  return owned.map((row, index) => {
    const earlier = owned[index - 1]
    const stored = earlier === undefined || earlier.typeId !== row.typeId ? null : intervalMetric(earlier, row, column.field)
    return { segmentId: row.segmentId, timestamp: row.timestamp, value: chartPointValue(stored, column) }
  })
}

export function chartColumnAvailable(section: string, rows: readonly DataRow[], column: EntityColumn): boolean {
  if (rows.some((row) => Object.hasOwn(row.values, column.field))) return true
  if (section !== "pg_stat_activity") return false
  const source = activityDurationSource(column.field)
  return source !== null && rows.some((row) => Object.hasOwn(row.values, source))
}

export interface PostgresMetricHistoryRequest {
  readonly dense: boolean
  readonly durationField: string | null
  readonly field: string | null
  readonly fields: readonly string[]
  readonly filters: Readonly<Record<string, string>> | null
}

export function postgresMetricHistoryRequest(row: DataRow, section: string, column: EntityColumn): PostgresMetricHistoryRequest {
  const dense = section === "pg_stat_statements" || section === "pg_store_plans"
  const activity = section === "pg_stat_activity"
  const durationField = !dense && activity ? activityDurationSource(column.field) : null
  const field = dense ? null : typeof column.physicalField === "string"
    ? column.physicalField
    : column.physicalField?.[row.typeId] ?? column.field
  const metricFields = dense ? denseHistoryFields(row.typeId, column.field)
    : durationField === null ? [field!] : durationField === "query_start" || durationField === "state_change" ? ["state", durationField] : [durationField]
  const fields = activity ? ["pid", ...metricFields] : metricFields
  const identities = identityFields(section, row.typeId).map((name) => [name, rawText(value(row, name))] as const)
  return {
    dense,
    durationField,
    field,
    fields,
    filters: identities.some(([, stored]) => stored === null)
      ? null
      : Object.fromEntries(identities as readonly (readonly [string, string])[]),
  }
}

export function postgresMetricHistorySamples(rows: readonly DataRow[], row: DataRow, section: string, column: EntityColumn, request: PostgresMetricHistoryRequest): readonly ChartPoint[] {
  const activity = section === "pg_stat_activity"
  const entityHistory = rows.filter((candidate) => !activity || sameEntity(candidate, row, section))
  if (request.dense) return denseMetricHistory(entityHistory, row.typeId, column)
  if (request.durationField === null) {
    if (request.field === null) return []
    return postgresMetricHistory(entityHistory, { ...column, field: request.field }, column.rate === true)
  }
  return activityDurationHistory(entityHistory, column.field as Parameters<typeof activityDurationHistory>[1])
}

export function usePostgresMetricHistory(row: DataRow, section: string, column: EntityColumn | undefined, hour: number, historyRevision: number): HistoryState<readonly ChartPoint[]> {
  const request = column === undefined ? null : postgresMetricHistoryRequest(row, section, column)
  const filters = request?.filters ?? null
  const ready = request !== null && request.fields.length !== 0 && filters !== null
  const target = ready ? JSON.stringify([hour, section, row.typeId, filters, column?.field]) : null
  return useHistoryRequest(target, historyRevision, !ready || column === undefined || request === null || filters === null ? null : async (signal) => {
    const rows = section === "pg_stat_activity"
      ? await loadSeries(hour, section, filters, request.fields, signal)
      : await loadSeries(hour, section, filters, request.fields, signal, row.typeId)
    return postgresMetricHistorySamples(rows, row, section, column, request)
  })
}

function historyFields(typeId: string, semantic: PostgresSemanticField): readonly string[] {
  if (semantic === "mean_exec_ms_per_call") {
    return uniqueText([
      physicalField(typeId, "calls_per_second"),
      physicalField(typeId, "execution_ms_per_second"),
    ])
  }
  return uniqueText([physicalField(typeId, semantic)])
}

const DENSE_DERIVED_FIELDS = new Set([
  "rows_per_call", "blocks_per_call", "hit_pct", "wal_per_call", "plan_time_pct", "cv",
  "min_exec_time_ms", "max_exec_time_ms", "mean_exec_time_ms", "stddev_exec_time_ms",
])

export function denseHistoryFields(typeId: string, field: string): readonly string[] {
  const available = new Set(registry.find((layout) => layout.typeId === typeId)?.columns ?? [])
  const present = (fields: readonly (string | null)[]) => uniqueText(fields.filter((name): name is string => name !== null && available.has(name)))
  const semantic = (...fields: readonly PostgresSemanticField[]) => present(fields.map((name) => physicalField(typeId, name)))
  if (isSemanticField(field)) return historyFields(typeId, field)
  if (field === "rows_per_call") return semantic("rows_per_second", "calls_per_second")
  if (field === "blocks_per_call") return present(["shared_blks_hit", "shared_blks_read", "local_blks_hit", "local_blks_read", ...semantic("calls_per_second")])
  if (field === "hit_pct") return present(["shared_blks_hit", "shared_blks_read"])
  if (field === "wal_per_call") return present(["wal_bytes", ...semantic("calls_per_second")])
  if (field === "plan_time_pct") return semantic("planning_ms_per_second", "execution_ms_per_second")
  if (DENSE_DERIVED_FIELDS.has(field)) return present(denseExecutionFields(typeId, field === "cv" ? ["mean", "stddev"] : [field.split("_")[0]! as "min" | "max" | "mean" | "stddev"]))
  return available.has(field) ? [field] : []
}

export function denseMetricHistory(rows: readonly DataRow[], typeId: string, column: EntityColumn): readonly ChartPoint[] {
  if (isSemanticField(column.field)) {
    const semantic = column.field
    return buildMetricSamples(postgresHistory(rows), (point) => Object.hasOwn(point, semantic) ? point[semantic] : undefined)
  }
  const ordered = rows.filter((row) => row.typeId === typeId).slice()
    .sort((left, right) => left.timestamp - right.timestamp || left.ordinal.localeCompare(right.ordinal))
  const dependencies = denseHistoryFields(typeId, column.field)
  if (!DENSE_DERIVED_FIELDS.has(column.field)) {
    return postgresMetricHistory(ordered, column, column.rate === true)
  }
  return ordered.flatMap((row, index) => {
    const stored = denseDerivedValue(ordered, index, typeId, column.field, dependencies)
    return stored === undefined ? [] : [{ segmentId: row.segmentId, timestamp: row.timestamp, value: chartPointValue(stored, column) }]
  })
}

function denseDerivedValue(rows: readonly DataRow[], index: number, typeId: string, field: string, dependencies: readonly string[]): number | null | undefined {
  const row = rows[index]!
  const rate = (name: string): number | null | undefined => {
    if (!Object.hasOwn(row.values, name)) return undefined
    let earlier: DataRow | undefined
    for (let before = index - 1; before >= 0; before -= 1) {
      if (Object.hasOwn(rows[before]!.values, name)) { earlier = rows[before]; break }
    }
    return earlier === undefined || earlier.typeId !== row.typeId ? null : intervalMetric(earlier, row, name)
  }
  const gauge = (name: string): number | null | undefined => Object.hasOwn(row.values, name) ? asNumber(value(row, name)) : undefined
  const quotient = (left: number | null | undefined, right: number | null | undefined): number | null | undefined => left === undefined || right === undefined
    ? undefined : left === null || right === null || right <= 0 ? null : left / right
  const calls = physicalField(typeId, "calls_per_second")
  if (field === "rows_per_call") return quotient(rate(dependencies.find((name) => name !== calls) ?? ""), calls === null ? undefined : rate(calls))
  if (field === "blocks_per_call") {
    if (calls === null) return undefined
    const blocks = dependencies.filter((name) => name !== calls).map(rate)
    if (blocks.some((stored) => stored === undefined)) return undefined
    if (blocks.some((stored) => stored === null)) return null
    return quotient(blocks.reduce<number>((total, stored) => total + (stored ?? 0), 0), rate(calls))
  }
  if (field === "hit_pct") {
    const hit = rate("shared_blks_hit")
    const read = rate("shared_blks_read")
    if (hit === undefined || read === undefined) return undefined
    if (hit === null || read === null || hit + read <= 0) return null
    return 100 * hit / (hit + read)
  }
  if (field === "wal_per_call") return quotient(rate("wal_bytes"), calls === null ? undefined : rate(calls))
  if (field === "plan_time_pct") {
    const planning = physicalField(typeId, "planning_ms_per_second")
    const execution = physicalField(typeId, "execution_ms_per_second")
    const plan = planning === null ? undefined : rate(planning)
    const run = execution === null ? undefined : rate(execution)
    if (plan === undefined || run === undefined) return undefined
    if (plan === null || run === null || plan + run <= 0) return null
    return 100 * plan / (plan + run)
  }
  if (field === "cv") return quotient(gauge(dependencies[1] ?? ""), gauge(dependencies[0] ?? ""))
  return gauge(dependencies[0] ?? "")
}

function denseExecutionFields(typeId: string, names: readonly ("min" | "max" | "mean" | "stddev")[]): readonly string[] {
  const old = typeId === "1002001" || PG_STORE_PLANS_TYPE_IDS.includes(typeId as typeof PG_STORE_PLANS_TYPE_IDS[number])
  return names.map((name) => old ? `${name}_time` : `${name}_exec_time`)
}

function isSemanticField(field: string): field is PostgresSemanticField {
  return [
    "calls_per_second", "execution_ms_per_second", "mean_exec_ms_per_call", "rows_per_second",
    "planning_ms_per_second", "shared_blk_read_ms_per_second", "shared_blk_write_ms_per_second",
    "local_blk_read_ms_per_second", "local_blk_write_ms_per_second",
    "temp_blk_read_ms_per_second", "temp_blk_write_ms_per_second",
  ].includes(field)
}

function uniqueText(values: readonly (string | null)[]): readonly string[] {
  return unique(values.filter((field): field is string => field !== null))
}

export function sameEntity(left: DataRow, right: DataRow, section: string): boolean {
  if (section === "pg_stat_activity") {
    const pid = rawText(value(left, "pid"))
    return pid !== null && pid === rawText(value(right, "pid"))
  }
  const fields = identityFields(section, left.typeId)
  return left.typeId === right.typeId
    && fields.every((field) => rawText(value(left, field)) === rawText(value(right, field)))
}

export function selectedEntity(rows: readonly DataRow[], current: DataRow | null, section: string): DataRow | null {
  if (current !== null) {
    const advanced = rows.find((row) => sameEntity(row, current, section))
    if (advanced !== undefined) return advanced
  }
  return null
}

export function postgresDatabaseCount(rows: readonly DataRow[]): number {
  return rows.filter((row) => asNumber(value(row, "datid")) !== 0).length
}

export function postgresBlockSize(rows: readonly DataRow[], cursor: number): number | null {
  const row = snapshot(rows, cursor).find((candidate) => rawText(value(candidate, "name")) === "block_size")
  const size = row === undefined ? null : asNumber(value(row, "setting"))
  return size !== null && Number.isSafeInteger(size) && size > 0 ? size : null
}

export function identityFields(section: string, typeId?: string): readonly string[] {
  if (section === "pg_stat_progress_vacuum") return ["pid", "datid", "relid"]
  if (section === "pg_stat_activity" || section === "pg_locks") return ["pid"]
  if (section === "pg_stat_io") return ["backend_type", "object", "context"]
  if (section === "pg_prepared_xacts") return ["datname"]
  if ((section === "pg_stat_statements" || section === "pg_store_plans") && typeId !== undefined) return postgresIdentity(typeId)
  return registry.find((layout) => layout.typeId === typeId)?.identity ?? (section === "pg_stat_database" ? ["datid"] : [])
}
