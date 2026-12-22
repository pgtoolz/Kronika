import { registry } from "kronika:registry"
import { rowMatchesLocator } from "./locator"
import { unique } from "./postgres-metrics"
import { relationRowKey, type RelationGroup, type RelationRow } from "./postgres-relations"

export type Cell = null | boolean | number | string | readonly number[] | { readonly [key: string]: unknown }

export const REGISTRY_BY_TYPE_ID = new Map(registry.map((layout) => [layout.typeId, layout]))
const REGISTRY_LOGICAL_NAMES = unique(registry.flatMap((layout) =>
  layout.logicalName === null ? [] : [layout.logicalName],
))

const POSTGRESQL_OVERVIEW = [
  "pg_stat_bgwriter",
  "pg_stat_checkpointer",
  "pg_stat_io",
  "pg_prepared_xacts",
  "pg_stat_statements_info",
] as const

export const PRODUCT_SECTION_GROUPS = {
  host: REGISTRY_LOGICAL_NAMES.filter((name) => name === "instance_metadata" || name.startsWith("os_")),
  postgresqlOverview: [...POSTGRESQL_OVERVIEW, "pg_wal_storage", "pg_stat_wal", "pg_stat_archiver"] as const,
  postgresqlSettings: ["pg_settings"] as const,
  postgresqlActivity: ["pg_stat_activity"] as const,
  postgresqlVacuum: ["pg_stat_progress_vacuum", "pg_stat_activity"] as const,
  postgresqlStatements: ["pg_stat_statements"] as const,
  postgresqlPlans: ["pg_store_plans", "pg_store_plans_info"] as const,
  postgresqlLocks: ["pg_locks"] as const,
  postgresqlDatabases: ["pg_stat_database"] as const,
  postgresqlTables: ["pg_stat_user_tables"] as const,
  postgresqlIndexes: ["pg_stat_user_indexes"] as const,
  events: REGISTRY_LOGICAL_NAMES.filter((name) => name.startsWith("pg_log_") || name === "pgbouncer_events"),
} as const

export const UI_SECTION_NAMES = unique(Object.values(PRODUCT_SECTION_GROUPS).flat())
export const UI_SECTION_NAME_SET = new Set(UI_SECTION_NAMES)

export interface SectionRequest {
  readonly section: string
  readonly fields?: readonly string[]
  readonly typeIds?: readonly string[]
  readonly fieldsByType?: Readonly<Record<string, readonly string[]>>
  readonly typeId?: string
  readonly pageSize?: number
  readonly defaultOrder?: readonly string[]
  readonly order?: Readonly<Record<string, readonly string[]>>
  readonly fallbackOrder?: readonly string[]
  readonly group?: RelationGroup
  readonly filters?: Readonly<Record<string, string>>
}

export const POSTGRESQL_CONTEXT_REQUESTS: readonly SectionRequest[] = [
  { section: "pg_settings", fields: ["name", "setting"] },
]

export const TIMELINE_REQUESTS: readonly SectionRequest[] = [{ section: "health" }]

export interface DataRow {
  readonly segmentId: string
  readonly logicalName: string
  readonly typeId: string
  readonly ordinal: string
  readonly timestamp: number
  readonly values: Readonly<Record<string, Cell>>
  readonly relation?: RelationRow
  readonly breakBefore?: boolean
}

export interface Point {
  readonly segmentId: string
  readonly logicalName: string
  readonly typeId: string
  readonly series: string
  readonly timestamp: number
  readonly identity: Readonly<Record<string, Cell>>
  readonly value: number | null
}

export interface Finding {
  readonly segmentId: string
  readonly logicalName: string
  readonly kind: "known_bad" | "spike" | "event"
  readonly typeId: string
  readonly timestamp: number
  readonly category: number | null
  readonly rowOrdinal: string
  readonly fieldOrdinal: number
}

export interface FindingGroup {
  readonly segmentId: string
  readonly logicalName: string
  readonly typeId: string
  readonly totalHits: number
  readonly shown: number
  readonly truncated: boolean
}

interface Section {
  readonly logical_name: string | null
  readonly type_id: string
}

export interface Segment {
  readonly id: string
  readonly min_ts: string
  readonly max_ts: string
  readonly cursor?: {
    readonly segment_id: string
    readonly wal_position: string
  }
  readonly sections: readonly Section[]
}

export interface HourData {
  readonly sections: Readonly<Record<string, readonly DataRow[]>>
  readonly rateColumns: Readonly<Record<string, readonly string[]>>
  readonly snapshotRows: readonly SnapshotRows[]
  readonly availableSections: readonly string[]
  readonly syntheticDemo?: boolean
  readonly postgresqlConfigured?: boolean
  readonly postgresqlPresent?: boolean
  readonly processes: readonly DataRow[]
  readonly activities: readonly DataRow[]
  readonly load: readonly DataRow[]
  readonly memory: readonly DataRow[]
  readonly pressure: readonly DataRow[]
  readonly health: readonly DataRow[]
  readonly points: readonly Point[]
  readonly lanePoints: readonly LanePoint[]
  readonly laneContexts: readonly LaneContext[]
  readonly findings: readonly Finding[]
  readonly findingGroups: readonly FindingGroup[]
}

export interface SnapshotRows {
  readonly logicalName: string
  readonly eligible: number
  /// Rows the requested statement scope kept off the page.
  readonly excluded: number
  readonly returned: number
  readonly hasMore: boolean
  readonly truncated: boolean
  readonly nextCursor: string | null
  readonly pageSize: number
  readonly orderBy: readonly string[]
  readonly orderDirection: "asc" | "desc"
  readonly from: number | null
  readonly to: number | null
  readonly group?: RelationGroup
}

export function snapshotRowKey(row: DataRow): string {
  if (row.relation !== undefined) return `${row.segmentId}:${relationRowKey(row)}`
  return `${row.segmentId}:${row.typeId}:${row.ordinal}`
}

export function appendSnapshotRows(
  current: readonly DataRow[],
  incoming: readonly DataRow[],
): readonly DataRow[] {
  const seen = new Set(current.map(snapshotRowKey))
  return [...current, ...incoming.filter((row) => {
    const key = snapshotRowKey(row)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })]
}

export function mergeSnapshotData(current: HourData, incoming: HourData, appendSection?: string): HourData {
  const sections: Record<string, readonly DataRow[]> = { ...current.sections }
  for (const [logicalName, rows] of Object.entries(incoming.sections)) {
    sections[logicalName] = appendSnapshotRows(current.sections[logicalName] ?? [], rows)
  }
  if (appendSection !== undefined && incoming.sections[appendSection] === undefined) {
    sections[appendSection] = current.sections[appendSection] ?? []
  }
  const rateColumns: Record<string, readonly string[]> = { ...current.rateColumns }
  for (const [logicalName, columns] of Object.entries(incoming.rateColumns)) {
    rateColumns[logicalName] = unique([...(rateColumns[logicalName] ?? []), ...columns])
  }
  return hourData({
    sections,
    rateColumns,
    snapshotRows: incoming.snapshotRows.length === 0 ? current.snapshotRows : incoming.snapshotRows,
    availableSections: unique([...current.availableSections, ...incoming.availableSections]),
    syntheticDemo: current.syntheticDemo === true || incoming.syntheticDemo === true,
    postgresqlConfigured: current.postgresqlConfigured === true || incoming.postgresqlConfigured === true,
    postgresqlPresent: current.postgresqlPresent === true || incoming.postgresqlPresent === true,
    points: [],
    lanePoints: [],
    laneContexts: [],
    findings: [],
  })
}

export interface DiskIdentity {
  readonly major: number
  readonly minor: number
  readonly name: string | null
  readonly scope: number | null
}

export interface LockGraph {
  readonly waiting: number
  readonly blockers: number
  readonly prepared: boolean
}

export interface LanePoint {
  readonly device?: DiskIdentity
  readonly locks?: LockGraph
  readonly segmentId: string
  readonly lane: string
  readonly timestamp: number
  readonly value: number | null
}

export interface LaneContext {
  readonly segmentId: string
  readonly postgresqlIntervalSeconds: number | null
  readonly osEnabled?: boolean | null
  readonly postgresqlProcessesShared?: boolean
  // instance_metadata.environment of the segment: 0 machine, 1 container.
  readonly environment: number | null
}

export type RecordedEnvironment = "machine" | "container"

export function recordedEnvironmentFromContexts(contexts: readonly LaneContext[]): RecordedEnvironment | null {
  const stated = contexts.filter((context) => context.environment !== null).at(-1)
  return stated === undefined ? null : stated.environment === 0 ? "machine" : stated.environment === 1 ? "container" : null
}

export interface TimelineLanes {
  readonly contexts: readonly LaneContext[]
  readonly points: readonly LanePoint[]
}

export interface TimelineData {
  readonly hour: number
  readonly lanePoints: readonly LanePoint[]
  readonly laneContexts: readonly LaneContext[]
  readonly lanes: Readonly<Record<string, readonly DataRow[]>>
  readonly availableHours: readonly number[]
  readonly segments: readonly SegmentBound[]
  readonly health: readonly DataRow[]
  readonly points: readonly Point[]
  readonly findings: readonly Finding[]
  readonly findingGroups: readonly FindingGroup[]
  readonly availableSections: readonly string[]
  readonly syntheticDemo?: boolean
  readonly postgresqlConfigured?: boolean
  readonly postgresqlPresent?: boolean
  // Server version and build; absent from older servers and standalone reports.
  readonly kronikaVersion?: string
  readonly kronikaBuild?: string
}

export interface TimelineRange {
  readonly from: number
  readonly toExclusive: number
}

export interface ResolvedLocator {
  readonly logicalName: string
  readonly row: DataRow
  readonly fieldName: string | null
}

export const ACTIVITY_FIELDS = [
  "pid", "leader_pid", "datid", "datname", "usename", "application_name", "client_addr", "backend_type",
  "state", "wait_event_type", "wait_event", "query", "query_id", "backend_xid_age",
  "backend_xmin_age", "backend_start", "xact_start", "query_start", "state_change",
] as const

export function hourOf(timeline: TimelineData): HourData {
  return hourData({
    sections: timeline.lanes,
    availableSections: timeline.availableSections,
    syntheticDemo: timeline.syntheticDemo ?? false,
    postgresqlConfigured: timeline.postgresqlConfigured ?? false,
    postgresqlPresent: timeline.postgresqlPresent ?? false,
    points: timeline.points,
    lanePoints: timeline.lanePoints,
    laneContexts: timeline.laneContexts,
    findings: timeline.findings,
    findingGroups: timeline.findingGroups,
  })
}

export function sampleAt(line: readonly DataRow[], cursor: number): number | null {
  let chosen: number | null = null
  for (const row of line) {
    if (row.timestamp <= cursor && (chosen === null || row.timestamp > chosen)) chosen = row.timestamp
  }
  return chosen ?? (line.length === 0 ? null : Math.min(...line.map((row) => row.timestamp)))
}

export function viewData(timeline: HourData, current: HourData): HourData {
  return hourData({
    sections: { ...timeline.sections, ...current.sections },
    rateColumns: current.rateColumns,
    snapshotRows: current.snapshotRows,
    availableSections: timeline.availableSections,
    syntheticDemo: timeline.syntheticDemo ?? false,
    postgresqlConfigured: timeline.postgresqlConfigured ?? false,
    postgresqlPresent: timeline.postgresqlPresent ?? false,
    points: timeline.points,
    lanePoints: timeline.lanePoints,
    laneContexts: timeline.laneContexts,
    findings: timeline.findings,
    findingGroups: timeline.findingGroups,
  })
}

export interface SegmentBound {
  readonly id: string
  readonly minTs: number
  readonly maxTs: number
  readonly activeWalPosition?: string
  readonly sections: readonly SegmentSection[]
}

export interface SegmentSection {
  readonly logicalName: string
  readonly typeId: string
}

export interface SnapshotRequestGroup {
  readonly anchor: SegmentBound
  readonly requests: readonly SectionRequest[]
}

export function sectionRows(data: HourData, logicalName: string): readonly DataRow[] {
  return data.sections[logicalName] ?? []
}

export function logicalNameForTypeId(typeId: string): string | null {
  if (typeId === "0") return "health"
  return REGISTRY_BY_TYPE_ID.get(typeId)?.logicalName ?? null
}

export function fieldNameForLocator(locator: Pick<Finding, "typeId" | "fieldOrdinal">): string | null {
  if (locator.typeId === "0") {
    if (locator.fieldOrdinal === 0) return "os_health"
    if (locator.fieldOrdinal === 1) return "overall_health"
    return null
  }
  return REGISTRY_BY_TYPE_ID.get(locator.typeId)?.columns[locator.fieldOrdinal] ?? null
}

export function resolveLoadedRow(
  data: Pick<HourData, "sections">,
  locator: Pick<Finding, "segmentId" | "typeId" | "rowOrdinal" | "timestamp">,
): DataRow | null {
  const logicalName = logicalNameForTypeId(locator.typeId)
  if (logicalName === null) return null
  return (data.sections[logicalName] ?? []).find((row) => rowMatchesLocator(row, locator)) ?? null
}

export function resolveLocator(data: Pick<HourData, "sections">, finding: Finding): ResolvedLocator | null {
  const fieldName = fieldNameForLocator(finding)
  const row = finding.typeId === "0"
    ? (data.sections.health ?? []).find((candidate) => candidate.segmentId === finding.segmentId
      && candidate.timestamp === finding.timestamp
      && fieldName !== null
      && Object.hasOwn(candidate.values, fieldName)) ?? null
    : resolveLoadedRow(data, finding)
  if (row === null) return null
  return {
    logicalName: row.logicalName,
    row,
    fieldName,
  }
}

export function hourData(input: {
  readonly sections: Readonly<Record<string, readonly DataRow[]>>
  readonly rateColumns?: Readonly<Record<string, readonly string[]>>
  readonly snapshotRows?: readonly SnapshotRows[]
  readonly availableSections: readonly string[]
  readonly syntheticDemo?: boolean
  readonly postgresqlConfigured?: boolean
  readonly postgresqlPresent?: boolean
  readonly points: readonly Point[]
  readonly lanePoints: readonly LanePoint[]
  readonly laneContexts?: readonly LaneContext[]
  readonly findings: readonly Finding[]
  readonly findingGroups?: readonly FindingGroup[]
}): HourData {
  const rows = (name: string) => input.sections[name] ?? []
  return {
    ...input,
    syntheticDemo: input.syntheticDemo ?? false,
    postgresqlConfigured: input.postgresqlConfigured ?? false,
    postgresqlPresent: input.postgresqlPresent ?? false,
    rateColumns: input.rateColumns ?? {},
    snapshotRows: input.snapshotRows ?? [],
    laneContexts: input.laneContexts ?? [],
    findingGroups: input.findingGroups ?? [],
    processes: rows("os_process"),
    activities: rows("pg_stat_activity"),
    load: rows("os_loadavg"),
    memory: rows("os_meminfo"),
    pressure: rows("os_psi"),
    health: rows("health"),
  }
}

/** Which statements a `pg_stat_statements` result includes; `workload` omits the collector's own. */
export type StatementScope = "all" | "workload"

export interface SnapshotOptions {
  readonly filters?: Readonly<Record<string, string>>
  readonly typeId?: string
  readonly rowOrdinal?: string
  readonly fullText?: boolean
  readonly cursor?: string
  readonly search?: string
  readonly firstMatch?: boolean
  readonly scope?: StatementScope
}

export interface SnapshotOrder {
  readonly column: string
  readonly descending: boolean
}

export type SnapshotDirection = "next" | "previous"

export interface SnapshotNeighbor {
  readonly at: number
  readonly segmentId: string
}

export function emptyHour(): HourData {
  return hourData({
    sections: {},
    rateColumns: {},
    availableSections: [],
    points: [],
    lanePoints: [],
    findings: [],
  })
}
