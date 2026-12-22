import { pgSectionOf, readAddress, type PgLens } from "./address"
import {
  POSTGRESQL_CONTEXT_REQUESTS,
  PRODUCT_SECTION_GROUPS,
  TIMELINE_REQUESTS,
  type HourData,
  type SectionRequest,
  type SnapshotOptions,
  type SnapshotRequestGroup,
  type StatementScope,
} from "./api"
import type { EntityContext } from "./entity-context"
import type { TableOrder } from "./entity-table"
import type { Lens, Locale } from "./model"
import type { PlanLens, StatementLens } from "./postgres-metrics"
import { isRelationLens, type RelationLens, type RelationSection } from "./postgres-relations"
import type { PostgresSection } from "./postgres-view"
import { LENS_FIELDS, processTableDefaultOrder } from "./process-table"
import type { SearchSurface } from "./search"
import { persistentStorage } from "./storage"
import { SYSTEM_REQUESTS } from "./system-view"

export type Theme = "dark" | "light"

export const EMPTY_DATA: HourData = {
  sections: {}, rateColumns: {}, snapshotRows: [], availableSections: [], syntheticDemo: false, postgresqlConfigured: false, postgresqlPresent: false, processes: [], activities: [], load: [], memory: [], pressure: [], health: [],
  points: [], lanePoints: [], laneContexts: [], findings: [], findingGroups: [],
}

export interface CurrentSnapshot {
  readonly companionPending: boolean
  readonly cursor: number | null
  readonly data: HourData
  readonly denseSection: string | null
  readonly owner: string | null
  readonly target: string | null
}

export const EMPTY_CURRENT_SNAPSHOT: CurrentSnapshot = { companionPending: false, cursor: null, data: EMPTY_DATA, denseSection: null, owner: null, target: null }

export const VIEW_REQUESTS: Readonly<Record<string, readonly SectionRequest[]>> = {
  host: [...TIMELINE_REQUESTS, ...SYSTEM_REQUESTS],
  "postgresql:overview": [...TIMELINE_REQUESTS, ...POSTGRESQL_CONTEXT_REQUESTS, { section: "pg_stat_activity", fields: ["datname", "application_name"] }],
  "postgresql:activity": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlActivity.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  "postgresql:vacuum": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlVacuum.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  "postgresql:locks": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlLocks.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  "postgresql:databases": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlDatabases.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  events: TIMELINE_REQUESTS,
}

export function processRequest(lens: Lens): SectionRequest {
  // Omit pageSize to request the complete snapshot for the tree.
  if (lens === "tree") return { section: "os_process" }
  const selected = processTableDefaultOrder(lens).column
  return {
    section: "os_process",
    pageSize: 200,
    defaultOrder: [selected],
    fallbackOrder: ["pid"],
    order: Object.fromEntries(LENS_FIELDS[lens].map((field) => [field.id, field.id === "command" ? ["cmdline", "comm"] : [field.field ?? field.id]])),
  }
}

function section(name: string): SectionRequest { return { section: name } }

const LOAD_SECONDS_KEY = "kronika.hourload-seconds"

export function readLastLoadSeconds(): number | null {
  try {
    const stored = persistentStorage.getItem(LOAD_SECONDS_KEY)
    if (stored === null) return null
    const seconds = Number(stored)
    return Number.isFinite(seconds) && seconds >= 1 ? seconds : null
  } catch {
    return null
  }
}

export function writeLastLoadSeconds(seconds: number): void {
  try {
    persistentStorage.setItem(LOAD_SECONDS_KEY, String(Math.round(seconds * 10) / 10))
  } catch {}
}

export function initialPageOptions(
  request: SectionRequest,
  context: EntityContext | null,
  pattern: string,
  relationFilters: Readonly<Record<string, string>>,
  scope?: StatementScope,
): SnapshotOptions {
  const filters = request.group === undefined
      ? context === null ? undefined : sortedFilters(Object.fromEntries(context.identity))
      : Object.keys(relationFilters).length === 0 && request.filters === undefined
        ? undefined
        : sortedFilters({ ...relationFilters, ...request.filters })
  return {
    ...(filters === undefined ? {} : { filters }),
    ...(request.group === undefined && context !== null ? { typeId: context.typeId } : {}),
    ...(pattern === "" ? {} : { search: pattern }),
    ...(scope === undefined || scope === "all" ? {} : { scope }),
  }
}

export function snapshotTargetKey(
  groups: readonly SnapshotRequestGroup[],
  cursor: number,
  order: TableOrder | null,
  options: SnapshotOptions | undefined,
): string {
  const keyed = (group: SnapshotRequestGroup) => {
    const sections = new Set(group.requests.map(({ section }) => section))
    const layouts = group.anchor.sections
      .filter(({ logicalName }) => sections.has(logicalName))
      .map(({ logicalName, typeId }) => [logicalName, typeId] as const)
      .sort(([leftName, leftType], [rightName, rightType]) => leftName.localeCompare(rightName) || leftType.localeCompare(rightType))
    return [group.anchor.id, layouts, group.requests] as const
  }
  return JSON.stringify([
    cursor,
    groups.map(keyed),
    order === null ? null : [order.column, order.descending],
    options ?? null,
  ])
}

function sortedFilters(filters: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(filters).sort(([left], [right]) => left.localeCompare(right)))
}

export function statementLensOf(lens: PgLens): StatementLens {
  return lens === "per_call" || lens === "io" || lens === "resources" || lens === "stability" ? lens : "load"
}

export function planLensOf(lens: PgLens): PlanLens {
  return lens === "timing" || lens === "io" || lens === "identity" ? lens : "load"
}

export function relationSectionOf(section: PostgresSection): RelationSection {
  return section === "indexes" ? "pg_stat_user_indexes" : "pg_stat_user_tables"
}

export function relationLensOf(section: PostgresSection, lens: PgLens): RelationLens {
  const relation = relationSectionOf(section)
  return isRelationLens(relation, lens) ? lens : relation === "pg_stat_user_tables" ? "access" : "usage"
}

export function relationFiltersOf(address: ReturnType<typeof readAddress>): Readonly<Record<string, string>> {
  return Object.fromEntries([
    ["datid", address.datid],
    ["schemaname", address.schema],
    ["relid", address.relid],
    ["indexrelid", address.indexrelid],
    ["tablespace_oid", address.tablespaceOid],
  ].flatMap(([name, stored]) => stored === null ? [] : [[name, stored]]))
}

export function relationSelectedKeyOf(address: ReturnType<typeof readAddress>): string | null {
  const section = pgSectionOf(address.view)
  return section === "tables" || section === "indexes" ? address.row : null
}

export function searchRowsAvailable(data: HourData, surface: SearchSurface): boolean {
  if (surface === "os_process") return data.processes.length !== 0
  return (data.sections[surface]?.length ?? 0) !== 0
}

export function relationFiltersForSection(filters: Readonly<Record<string, string>>, section: "tables" | "indexes"): Readonly<Record<string, string>> {
  if (section === "indexes") return filters
  const { indexrelid: _, ...tableFilters } = filters
  return tableFilters
}

export function initialTheme(): Theme {
  try {
    const saved = persistentStorage.getItem("kronika.theme")
    if (saved === "dark" || saved === "light") return saved
  } catch {}
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"
}

export function initialLocale(): Locale {
  try {
    const saved = persistentStorage.getItem("kronika.locale")
    if (saved === "ru" || saved === "en") return saved
  } catch {}
  for (const language of navigator.languages) {
    if (language.toLowerCase().startsWith("ru")) return "ru"
    if (language.toLowerCase().startsWith("en")) return "en"
  }
  return "en"
}
