import { registry } from "kronika:registry"
import { loadSnapshot, type DataRow } from "./api"
import type { Translate } from "./help"
import { humanBytes, humanCores, humanDuration, humanPercent, measure, rawText, value, type Locale } from "./model"
import type { EntityHistoryRequest, RegistryColumn, SystemEntityColumn } from "./system-catalog"
import { entityRowKey, systemEntityRows } from "./system-rows"
import { physicalField, uniqueStrings } from "./system-values"

export function chartableEntityColumns(columns: readonly SystemEntityColumn[]): readonly SystemEntityColumn[] {
  return columns.filter((column) => column.chartable !== false && (column.kind === "number"
    || column.kind === "estimated_rows"
    || column.kind === "bytes"
    || column.kind === "kib"
    || column.kind === "milliseconds"
    || column.kind === "duration"
    || column.kind === "microseconds"
    || column.kind === "percent"
    || column.kind === "cores"))
}

export async function loadSelectedCgroupRow(segmentId: string, cursor: number, section: string, selectedRequest: NonNullable<ReturnType<typeof cgroupSelectionRequest>>, signal: AbortSignal): Promise<DataRow | null> {
  const incoming = await loadSnapshot(segmentId, cursor, [{ section, typeId: selectedRequest.typeId, pageSize: 1 }], signal, undefined, { filters: selectedRequest.where })
  const row = systemEntityRows(incoming, section, cursor)[0] ?? null
  if (row === null || registry.find((layout) => layout.typeId === row.typeId)?.logicalName !== "os_cgroup_cpu") return row
  const path = rawText(value(row, "cgroup_path"))
  const scope = rawText(value(row, "scope"))
  if (path === null || scope === null) return row
  const context = await loadSnapshot(row.segmentId, row.timestamp, [{ section: "os_cgroup_context", fields: ["cpu_path", "scope", "cpuset_cpus"], pageSize: 1 }], signal, undefined, { filters: { cpu_path: path, scope } })
  return systemEntityRows({ ...incoming, sections: { ...incoming.sections, os_cgroup_context: context.sections.os_cgroup_context ?? [] } }, section, cursor)[0] ?? null
}

export function cgroupSelectionRequest(key: string, section: string): { readonly typeId: string; readonly where: Readonly<Record<string, string>> } | null {
  if (!entityKeyOwnedBySection(key, section)) return null
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed) || typeof parsed[1] !== "string" || !Array.isArray(parsed[2])) return null
    const layout = registry.find((candidate) => candidate.typeId === parsed[1])
    if (layout === undefined || layout.identity.length !== parsed[2].length || !parsed[2].every((stored: unknown) => typeof stored === "string")) return null
    return { typeId: parsed[1], where: Object.fromEntries(layout.identity.map((field, index) => [field, parsed[2][index]])) }
  } catch { return null }
}

export function diskSelectionHistoryRequest(key: string, column: SystemEntityColumn): EntityHistoryRequest | null {
  const selection = cgroupSelectionRequest(key, "os_diskstats")
  if (selection === null || !chartableEntityColumns([column]).includes(column)) return null
  const field = physicalField(column, selection.typeId)
  return { ...selection, section: "os_diskstats", fields: uniqueStrings([...(column.historyFields ?? [field]), "major", "minor", "device"]), key: JSON.stringify([selection.typeId, Object.entries(selection.where), field]) }
}

export function entitySelectionMatches(row: DataRow, key: string): boolean {
  if (row.logicalName !== "os_diskstats") return entityRowKey(row) === key
  const selection = cgroupSelectionRequest(key, "os_diskstats")
  return selection !== null && selection.typeId === row.typeId && Object.entries(selection.where).every(([field, stored]) => rawText(value(row, field)) === stored)
}

export function entityHistoryRequest(row: DataRow, column: SystemEntityColumn): EntityHistoryRequest | null {
  if (!chartableEntityColumns([column]).includes(column)) return null
  const layout = registry.find((candidate) => candidate.typeId === row.typeId)
  if (layout === undefined || layout.logicalName === null || layout.identity.length === 0) return null
  const identities = layout.identity.map((field) => [field, rawText(value(row, field))] as const)
  if (identities.some(([, stored]) => stored === null)) return null
  const field = physicalField(column, row.typeId)
  const where = Object.fromEntries(identities) as Readonly<Record<string, string>>
  const fields = uniqueStrings([...(column.historyFields ?? [field]), ...layout.identity])
  return {
    fields,
    key: JSON.stringify([row.typeId, identities, field]),
    section: layout.logicalName,
    typeId: row.typeId,
    where,
  }
}

export function sharedCgroupPath(rows: readonly DataRow[]): string | null {
  const first = rawText(value(rows[0] ?? null, "cgroup_path"))
  if (first === null || first === "") return null
  return rows.every((row) => rawText(value(row, "cgroup_path")) === first) ? first : null
}

// A panel accepts only selection keys carrying one of its type IDs.
export function entityKeyOwnedBySection(key: string, section: string): boolean {
  let typeId: string | null = null
  if (key.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(key)
      if (Array.isArray(parsed) && typeof parsed[1] === "string") typeId = parsed[1]
    } catch {
      typeId = null
    }
  } else {
    typeId = key.split(":")[1] ?? null
  }
  if (typeId === null) return false
  return registry.some((layout) => layout.typeId === typeId && (layout.logicalName === section || section.replace("_v2_", "_") === layout.logicalName))
}

export function entityMetricUnit(column: SystemEntityColumn, locale: Locale, metadata: RegistryColumn | null, t: Translate): string {
  const perSecond = metadata?.class === "cumulative" || column.rate === true ? t("unit.per_second") : ""
  if (column.kind === "cores") return "cores"
  if (column.field === "speed_mbit") return "Mbit/s"
  if (column.field === "mhz_max") return "MHz"
  if (column.kind === "bytes" || column.kind === "kib") return ""
  if (column.kind === "milliseconds" || column.kind === "duration" || column.kind === "microseconds") return perSecond
  if (column.kind === "percent") return "%"
  if (metadata?.unit === "sectors") return `${locale === "ru" ? "секторы" : "sectors"}${perSecond}`
  return metadata?.class === "cumulative" ? `1${perSecond}` : (locale === "ru" ? "количество" : "count")
}

export function entityMetricValue(reading: number, locale: Locale, column: SystemEntityColumn, metadata: RegistryColumn | null, t: Translate): string {
  const suffix = metadata?.class === "cumulative" || column.rate === true ? t("unit.per_second") : ""
  if (column.kind === "cores") return humanCores(reading, locale)
  if (column.field === "speed_mbit") return measure(reading, locale, " Mbit/s")
  if (column.field === "mhz_max") return measure(reading, locale, " MHz")
  if (column.kind === "bytes") return humanBytes(reading, locale, suffix)
  if (column.kind === "kib") return humanBytes(reading * 1024, locale, suffix)
  if (column.kind === "milliseconds" || column.kind === "duration") return humanDuration(reading, locale, "milliseconds", suffix)
  if (column.kind === "microseconds") return humanDuration(reading, locale, "microseconds", suffix)
  if (column.kind === "percent") return humanPercent(reading, locale)
  return measure(reading, locale, suffix)
}
