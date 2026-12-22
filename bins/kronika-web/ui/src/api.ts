import { fixtureSnapshot } from "./api-fixture"
import { batchableSnapshotSection, matchesSnapshotSection, requestedSnapshotOrder, snapshotOrder, snapshotRequestGroups } from "./api-layout"
import {
  emptyHour,
  hourData,
  mergeSnapshotData,
  type DataRow,
  type HourData,
  type SectionRequest,
  type SegmentBound,
  type SnapshotDirection,
  type SnapshotNeighbor,
  type SnapshotOptions,
  type SnapshotOrder,
  type SnapshotRequestGroup,
  type SnapshotRows,
} from "./api-model"
import { integer, layoutRecord, request, requiredText, rowValues } from "./api-wire"
import { PG_STAT_STATEMENTS_TYPE_IDS, PG_STORE_PLANS_TYPE_IDS, unique } from "./postgres-metrics"
import {
  parseRelationLayout,
  parseRelationRow,
  relationGroup,
  relationLayoutKey,
  relationRateFields,
  type RelationLayout,
} from "./postgres-relations"
import { canonicalSearch } from "./search"
export {
  type Cell,
  PRODUCT_SECTION_GROUPS,
  type SectionRequest,
  POSTGRESQL_CONTEXT_REQUESTS,
  TIMELINE_REQUESTS,
  type DataRow,
  type Point,
  type Finding,
  type FindingGroup,
  type HourData,
  type SnapshotRows,
  snapshotRowKey,
  appendSnapshotRows,
  mergeSnapshotData,
  type DiskIdentity,
  type LockGraph,
  type LanePoint,
  type LaneContext,
  type RecordedEnvironment,
  recordedEnvironmentFromContexts,
  type TimelineLanes,
  type TimelineData,
  type TimelineRange,
  type ResolvedLocator,
  ACTIVITY_FIELDS,
  hourOf,
  sampleAt,
  viewData,
  type SegmentBound,
  type SegmentSection,
  type SnapshotRequestGroup,
  sectionRows,
  logicalNameForTypeId,
  fieldNameForLocator,
  resolveLoadedRow,
  resolveLocator,
  type StatementScope,
  type SnapshotOptions,
  type SnapshotOrder,
  type SnapshotDirection,
  type SnapshotNeighbor,
} from "./api-model"
export { loadTimeline, loadTimelineLanes, withTimelineLanes, healthRows } from "./api-timeline"
export { loadSeries, loadHeatmap } from "./api-history"
export { loadEventGroups, type EventRowDetail, loadEventRowDetail } from "./api-events"
export { acceptResponse } from "./api-wire"
export { segmentAt, segmentBoundAt, recordedLayouts, cgroupLegacySection, snapshotRequestGroups, requestsForSegment } from "./api-layout"
export { fixtureDerivedOrderValue } from "./api-fixture"

const CELL_TEXT = 160
const RELATED_STATEMENT_TEXT_PAGE_SIZE = 1
const RELATED_STATEMENT_TEXT_FIELDS = ["query"] as const
const RELATED_STATEMENT_TEXT_FIELDS_BY_TYPE = Object.fromEntries(
  PG_STAT_STATEMENTS_TYPE_IDS.map((typeId) => [typeId, RELATED_STATEMENT_TEXT_FIELDS]),
)

// The Plans panel on a selected statement: identity plus the whole-snapshot
// counters the Plans table's totals lens shows for the same rows.
const RELATED_PLAN_FIELDS = ["planid", "calls", "total_time"] as const
const RELATED_PLAN_FIELDS_BY_TYPE = Object.fromEntries(
  PG_STORE_PLANS_TYPE_IDS.map((typeId) => [typeId, RELATED_PLAN_FIELDS]),
)
const RELATED_PLAN_PAGE_SIZE = 20

// The Statement panel on a selected plan: the text plus the counters every
// pg_stat_statements layout carries under one name or the other.
const RELATED_STATEMENT_FIELDS_BY_TYPE = Object.fromEntries(PG_STAT_STATEMENTS_TYPE_IDS.map((typeId) => [
  typeId,
  typeId === "1002001"
    ? ["query", "calls", "rows", "total_time", "mean_time"]
    : ["query", "calls", "rows", "total_exec_time", "mean_exec_time"],
]))

// A missing neighbor is provisional for an active recording. Each step asks
// again, while ordinary immutable snapshot requests keep browser caching.
export async function loadSnapshotNeighbor(
  sections: readonly string[],
  at: number,
  direction: SnapshotDirection,
  signal: AbortSignal,
  bounds?: { readonly from: number; readonly to: number },
): Promise<SnapshotNeighbor | null> {
  const query = new URLSearchParams({ at: String(at), direction })
  for (const section of sections) query.append("section", section)
  if (bounds !== undefined) {
    query.set("from", String(bounds.from))
    query.set("to", String(bounds.to))
  }
  const records = await request(`/api/snapshot/neighbor?${query}`, signal, undefined, "no-store")
  const record = records[0]
  if (records.length !== 1 || record?.record !== "snapshot_neighbor") throw new Error("invalid snapshot neighbor response")
  if (record.at === null && record.segment_id === null) return null
  if (typeof record.at !== "string" || !/^-?\d+$/.test(record.at)
    || typeof record.segment_id !== "string" || !/^\d+$/.test(record.segment_id)) throw new Error("invalid snapshot neighbor coordinates")
  const timestamp = Number(record.at)
  const movement = direction === "next" ? timestamp - at : at - timestamp
  if (!Number.isSafeInteger(timestamp) || movement < 1_000_000
    || bounds !== undefined && (timestamp < bounds.from || timestamp > bounds.to)) throw new Error("invalid snapshot neighbor timestamp")
  return { at: timestamp, segmentId: record.segment_id }
}

export async function loadSnapshot(
  segmentId: string,
  at: number,
  sections: readonly (SectionRequest | string)[],
  signal: AbortSignal,
  order?: SnapshotOrder | undefined,
  options?: SnapshotOptions | Readonly<Record<string, string>> | undefined,
): Promise<HourData> {
  const requests = sections.map((section) => typeof section === "string" ? { section } : section)
  const chosen = snapshotOptions(options)
  if (requests.length === 0) return emptyHour()
  if ((chosen.filters !== undefined || chosen.typeId !== undefined || chosen.rowOrdinal !== undefined
      || chosen.cursor !== undefined || chosen.search !== undefined || chosen.firstMatch === true)
    && requests.length !== 1) {
    throw new Error("a filtered, searched, paged, or exact snapshot needs one section")
  }
  if (requests.some((request) => request.pageSize !== undefined) && requests.length !== 1) {
    throw new Error("a paged snapshot needs one section")
  }
  if (chosen.rowOrdinal !== undefined && chosen.typeId === undefined && requests[0]?.typeId === undefined) {
    throw new Error("an exact snapshot row needs typeId")
  }
  if (chosen.rowOrdinal !== undefined && chosen.filters !== undefined) {
    throw new Error("an exact snapshot row cannot carry filters")
  }
  if (chosen.rowOrdinal !== undefined && (chosen.cursor !== undefined || chosen.search !== undefined)) {
    throw new Error("an exact snapshot row cannot carry paging or search")
  }
  if (chosen.cursor !== undefined && requests[0]?.pageSize === undefined) {
    throw new Error("a snapshot cursor needs a paged section")
  }
  for (const section of requests) {
    if (section.fieldsByType !== undefined) {
      throw new Error(`the ${section.section} projection needs the cursor segment`)
    }
    if (section.typeId !== undefined && chosen.typeId !== undefined && section.typeId !== chosen.typeId) {
      throw new Error(`the ${section.section} snapshot has conflicting type IDs`)
    }
    if (section.fields !== undefined && section.fields.length === 0) {
      throw new Error(`the ${section.section} projection has no physical fields`)
    }
  }
  signal.throwIfAborted()
  const fixture = fixtureSnapshot(segmentId, at, requests, chosen, order)
  if (fixture !== null) return fixture
  const whole = requests.filter((section) => batchableSnapshotSection(section) && section.fields === undefined)
  const projected = requests.filter((section) => batchableSnapshotSection(section) && section.fields !== undefined)
  const individual = requests.filter((section) => !batchableSnapshotSection(section))
  const batches = chosen.filters !== undefined || chosen.typeId !== undefined || chosen.rowOrdinal !== undefined
    ? requests.map((section) => [section] as const)
    : [
        ...(whole.length === 0 ? [] : [whole]),
        ...(projected.length === 0 ? [] : [projected]),
        ...individual.map((section) => [section] as const),
      ]
  const responses = await Promise.all(batches.map(async (batch) => {
    const query = snapshotQuery(at, batch, order, chosen)
    return request(`/api/segments/${encodeURIComponent(segmentId)}/snapshot?${query}`, signal)
  }))
  const records = responses.flat()
  const layouts = new Map<string, { readonly logicalName: string; readonly columns: readonly string[] }>()
  const relationLayouts = new Map<string, RelationLayout>()
  const grouped: Record<string, DataRow[]> = {}
  const rateColumns: Record<string, readonly string[]> = {}
  const snapshotRows: SnapshotRows[] = []
  for (const section of requests) grouped[section.section] = []
  for (const record of records) {
    const layout = layoutRecord(record)
    const relationLayout = parseRelationLayout(record)
    if (relationLayout !== null) {
      relationLayouts.set(relationLayoutKey(relationLayout), relationLayout)
      rateColumns[relationLayout.logicalName] = unique([
        ...(rateColumns[relationLayout.logicalName] ?? []),
        ...relationRateFields(relationLayout),
      ])
    } else if (layout !== null) {
      const logicalName = requiredText(layout.logicalName, "logical name")
      layouts.set(layout.typeId, {
        logicalName,
        columns: layout.columns,
      })
      if (Array.isArray(record.rates)) {
        rateColumns[logicalName] = unique([
          ...(rateColumns[logicalName] ?? []),
          ...record.rates.map((name) => requiredText(name, "rate column")),
        ])
      }
    } else if (record.record === "relation") {
      const row = parseRelationRow(record, relationLayouts, segmentId, at)
      if (row === null) throw new Error("relation record is invalid")
      const rows = grouped[row.logicalName] ?? []
      rows.push(row)
      grouped[row.logicalName] = rows
    } else if (record.record === "row") {
      const typeId = requiredText(record.type_id, "row type_id")
      const layout = layouts.get(typeId)
      const values = record.values
      if (layout === undefined || !Array.isArray(values)) {
        throw new Error(`row for layout ${typeId} arrived before its layout`)
      }
      const { columns, logicalName } = layout
      const requestedName = requests.find((request) => request.section === logicalName)?.section
        ?? requests.find((request) => matchesSnapshotSection(request.section, logicalName))?.section
        ?? logicalName
      const rows = grouped[requestedName] ?? []
      rows.push({
        segmentId: requiredText(record.segment_id, "row segment id"),
        logicalName,
        typeId,
        ordinal: requiredText(record.ordinal, "row ordinal"),
        timestamp: record.timestamp === null ? at : integer(record.timestamp, "row timestamp"),
        values: rowValues(columns, values),
      })
      grouped[requestedName] = rows
    } else if (record.record === "snapshot_page") {
      const logicalName = requiredText(record.logical_name, "snapshot page logical name")
      if ((record.order_direction !== "asc" && record.order_direction !== "desc")
        || typeof record.has_more !== "boolean"
        || typeof record["truncated"] !== "boolean"
        || !Array.isArray(record.order_by)
        || (record.next_cursor !== null && typeof record.next_cursor !== "string")) {
        throw new Error(`snapshot page for ${logicalName} is invalid`)
      }
      snapshotRows.push({
        logicalName,
        eligible: integer(record["eligible"], "eligible row count"),
        excluded: record["excluded"] === undefined ? 0 : integer(record["excluded"], "excluded row count"),
        returned: integer(record["returned"], "returned row count"),
        hasMore: record.has_more,
        truncated: record["truncated"],
        nextCursor: record.next_cursor,
        pageSize: integer(record.page_size, "snapshot page size"),
        orderBy: record.order_by.map((field) => requiredText(field, "snapshot order field")),
        orderDirection: record.order_direction,
        from: record.from === null ? null : integer(record.from, "snapshot interval start"),
        to: record.to === null ? null : integer(record.to, "snapshot interval end"),
        ...(record.group === undefined ? {} : { group: relationGroup(record.group) }),
      })
    }
  }
  return hourData({
    sections: grouped,
    rateColumns,
    snapshotRows,
    availableSections: unique(requests.map((section) => section.section)),
    points: [],
    lanePoints: [],
    findings: [],
    findingGroups: [],
  })
}

export async function loadSnapshotGroups(
  groups: readonly SnapshotRequestGroup[],
  at: number,
  signal: AbortSignal,
  order?: SnapshotOrder | undefined,
): Promise<HourData> {
  const snapshots = await Promise.all(groups.map((group) => loadSnapshot(
    group.anchor.id,
    at,
    group.requests,
    signal,
    order,
  )))
  return snapshots.reduce((current, incoming) => mergeSnapshotData(current, incoming), emptyHour())
}

// Fetch one page at or before the cursor; the Plans view shows the rest.
export async function loadRelatedPlanRows(
  segments: readonly SegmentBound[],
  at: number,
  search: string,
  signal: AbortSignal,
): Promise<readonly DataRow[]> {
  const [group] = snapshotRequestGroups(segments, at, [{
    section: "pg_store_plans",
    typeIds: PG_STORE_PLANS_TYPE_IDS,
    fieldsByType: RELATED_PLAN_FIELDS_BY_TYPE,
    pageSize: RELATED_PLAN_PAGE_SIZE,
  }])
  const [request] = group?.requests ?? []
  if (group === undefined || request === undefined) return []
  signal.throwIfAborted()
  const page = await loadSnapshot(group.anchor.id, at, [request], signal, undefined, { search })
  return page.sections.pg_store_plans ?? []
}

// The one statement matching a plan's identity expression. An ordinary paged
// search, not `first_match`: the server pins that shortcut to a text-only
// projection, and this panel wants the counters too.
export async function loadRelatedStatementRow(
  segments: readonly SegmentBound[],
  at: number,
  search: string,
  signal: AbortSignal,
): Promise<DataRow | null> {
  const [group] = snapshotRequestGroups(segments, at, [{
    section: "pg_stat_statements",
    typeIds: PG_STAT_STATEMENTS_TYPE_IDS,
    fieldsByType: RELATED_STATEMENT_FIELDS_BY_TYPE,
    pageSize: RELATED_STATEMENT_TEXT_PAGE_SIZE,
  }])
  const [request] = group?.requests ?? []
  if (group === undefined || request === undefined) return null
  signal.throwIfAborted()
  const page = await loadSnapshot(group.anchor.id, at, [request], signal, undefined, { fullText: true, search })
  return page.sections.pg_stat_statements?.[0] ?? null
}

export async function loadRelatedStatementTextRow(
  segments: readonly SegmentBound[],
  at: number,
  queryId: string,
  signal: AbortSignal,
): Promise<DataRow | null> {
  const search = canonicalSearch([{ key: "query_id", value: queryId }], "pg_stat_statements")
  if (search === null) return null
  const [group] = snapshotRequestGroups(segments, at, [{
    section: "pg_stat_statements",
    typeIds: PG_STAT_STATEMENTS_TYPE_IDS,
    fieldsByType: RELATED_STATEMENT_TEXT_FIELDS_BY_TYPE,
    pageSize: RELATED_STATEMENT_TEXT_PAGE_SIZE,
  }])
  const [request] = group?.requests ?? []
  if (group === undefined || request === undefined) return null

  signal.throwIfAborted()
  const page = await loadSnapshot(
    group.anchor.id,
    at,
    [request],
    signal,
    undefined,
    { firstMatch: true, fullText: true, search },
  )
  return page.sections.pg_stat_statements?.[0] ?? null
}

function snapshotQuery(
  at: number,
  sections: readonly SectionRequest[],
  order: SnapshotOrder | undefined,
  options: SnapshotOptions,
): string {
  const section = sections.length === 1 ? sections[0] : undefined
  const typeId = section?.typeId ?? options.typeId
  const fields = section?.fields ?? unique(sections.flatMap((request) => request.fields ?? []))
  const ordered = section === undefined || options.rowOrdinal !== undefined
    ? []
    : snapshotOrder(section, order)
  const requestedOrder = section === undefined || order === undefined ? undefined : requestedSnapshotOrder(section, order)
  return [
    `at=${at}`,
    // Give latest-across-segments responses their own immutable cache URL.
    ...(options.rowOrdinal === undefined ? ["selection=latest"] : []),
    ...sections.map((request) => `section=${encodeURIComponent(request.section)}`),
    ...fields.map((field) => `field=${encodeURIComponent(field)}`),
    ...ordered.map((field) => `by=${encodeURIComponent(field)}`),
    ...(section?.group === undefined ? [] : [`group=${section.group}`]),
    ...(requestedOrder === undefined || order?.descending !== false ? [] : ["direction=asc"]),
    ...(section?.pageSize === undefined || options.rowOrdinal !== undefined ? [] : [`page_size=${section.pageSize}`]),
    ...(options.fullText === true ? [] : [`text=${CELL_TEXT}`]),
    ...(options.cursor === undefined ? [] : [`cursor=${encodeURIComponent(options.cursor)}`]),
    ...(options.search === undefined ? [] : [`search=${encodeURIComponent(options.search)}`]),
    ...(options.firstMatch === true ? ["first_match=1"] : []),
    ...(options.scope === undefined || options.scope === "all" ? [] : [`scope=${options.scope}`]),
    ...Object.entries(options.filters ?? {}).map(([column, value]) =>
      `where.${encodeURIComponent(column)}=${encodeURIComponent(value)}`),
    ...(typeId === undefined ? [] : [`type_id=${encodeURIComponent(typeId)}`]),
    ...(options.rowOrdinal === undefined ? [] : [`row_ordinal=${encodeURIComponent(options.rowOrdinal)}`]),
  ].join("&")
}

function snapshotOptions(
  value: SnapshotOptions | Readonly<Record<string, string>> | undefined,
): SnapshotOptions {
  if (value === undefined) return {}
  if ("filters" in value || "typeId" in value || "rowOrdinal" in value || "fullText" in value
    || "cursor" in value || "search" in value || "firstMatch" in value || "scope" in value) {
    return value as SnapshotOptions
  }
  return { filters: value as Readonly<Record<string, string>> }
}
