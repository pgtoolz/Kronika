import {
  hourData,
  logicalNameForTypeId,
  UI_SECTION_NAME_SET,
  UI_SECTION_NAMES,
  type Cell,
  type DataRow,
  type DiskIdentity,
  type Finding,
  type FindingGroup,
  type HourData,
  type LaneContext,
  type LanePoint,
  type LockGraph,
  type Point,
  type Segment,
  type TimelineData,
  type TimelineLanes,
  type TimelineRange,
} from "./api-model"
import { cellRecord, finiteNumber, floorHour, integer, layoutRecord, request, requiredText, rowValues, type RowLayout } from "./api-wire"
import { bundledFixtureHour, bundledFixtureRange } from "./fixture"
import { unique } from "./postgres-metrics"

export async function loadTimeline(
  start: number | null,
  signal: AbortSignal,
  onBytes?: (received: number) => void,
  visibleRange: TimelineRange | null = null,
): Promise<TimelineData> {
  const range = bundledFixtureRange()
  const requested = floorHour(start ?? range?.from ?? 0)
  const fixture = bundledFixtureHour(requested)
  if (fixture !== null && range !== null) {
    return {
      hour: requested, availableHours: unique([floorHour(range.from), floorHour(range.to)]),
      segments: [], lanePoints: fixture.lanePoints, laneContexts: fixture.laneContexts, lanes: fixture.sections, health: fixture.health, points: fixture.points,
      findings: fixture.findings,
      findingGroups: fixture.findingGroups,
      availableSections: fixture.availableSections,
      syntheticDemo: false,
      postgresqlConfigured: fixture.availableSections.some((name) => name.startsWith("pg_")),
      postgresqlPresent: fixture.availableSections.some((name) => name.startsWith("pg_") && !name.startsWith("pg_log_")),
    }
  }
  const query = new URLSearchParams({ part: "base" })
  if (start !== null || visibleRange !== null) {
    const window = timelineWindow(requested, visibleRange)
    query.set("from", String(window.from))
    query.set("to", String(window.toExclusive - 1))
  }
  const records = await request(`/api/hour?${query}`, signal, onBytes)
  const header = records.find((record) => record.record === "hour")
  const catalog = records.find((record) => record.record === "catalog")
  const hour = header?.from === null || header?.from === undefined
    ? floorHour(Date.now() * 1_000)
    : floorHour(integer(header.from, "hour start"))
  const end = hour + 3_600_000_000
  const all = catalogSegments(records)
  const segments = all
    .filter((segment) => Number(segment.min_ts) < end && Number(segment.max_ts) >= hour)
    .map((segment) => ({
      id: segment.id,
      minTs: Number(segment.min_ts),
      maxTs: Number(segment.max_ts),
      ...(segment.cursor === undefined ? {} : {
        activeWalPosition: activePosition(segment),
      }),
      sections: segment["sections"].flatMap((section) => section.logical_name === null ? [] : [{
        logicalName: section.logical_name,
        typeId: section.type_id,
      }]),
    }))
  const points: Point[] = []
  const findings: Finding[] = []
  const findingGroups: FindingGroup[] = []
  const lanePoints: LanePoint[] = []
  const lanes: Record<string, DataRow[]> = { [HEALTH]: [] }
  const layouts = new Map<string, RowLayout>()
  let segmentId = ""
  for (const record of records) {
    const layout = layoutRecord(record)
    if (record.record === "index") {
      segmentId = requiredText((record.segment as { readonly id: unknown }).id, "index segment id")
    } else if (record.record === "point") {
      points.push(indexPoint(record, segmentId, HEALTH))
    } else if (isFindingRecord(record)) {
      findings.push(indexFinding(record, segmentId, HEALTH))
    } else if (record.record === "findings") {
      const typeId = requiredText(record.type_id, "finding group type_id")
      const logicalName = typeof record.logical_name === "string"
        ? record.logical_name
        : logicalNameForTypeId(typeId) ?? HEALTH
      const totalHits = integer(record.total_hits, "finding hit count")
      if (typeof record["truncated"] !== "boolean") throw new Error("finding truncation flag is invalid")
      findingGroups.push({
        segmentId,
        logicalName,
        typeId,
        totalHits,
        shown: 0,
        truncated: record["truncated"],
      })
    } else if (layout !== null) {
      layouts.set(layout.typeId, layout)
    } else if (record.record === "row") {
      const row = laneRow(record, segmentId, layouts)
      if (row !== null) (lanes[row.logicalName] ??= []).push(row)
    }
  }
  lanes[HEALTH] = healthRows(points) as DataRow[]
  const resolvedFindingGroups = findingGroups.map((group) => ({
    ...group,
    shown: findings.filter((finding) => finding.segmentId === group.segmentId && finding.typeId === group.typeId).length,
  }))
  return {
    hour,
    lanePoints,
    laneContexts: [],
    lanes,
    availableHours: ((header?.available_hours ?? []) as readonly string[])
      .map((value) => integer(value, "available hour")),
    segments,
    health: lanes[HEALTH] ?? [],
    points,
    findings,
    findingGroups: resolvedFindingGroups,
    availableSections: availableSectionNames(all),
    syntheticDemo: catalog?.demo === "synthetic",
    postgresqlConfigured: sourceConfigured(catalog, "postgresql"),
    postgresqlPresent: sourceMetricsPresent(catalog, "postgresql"),
    ...(typeof catalog?.["kronika_version"] === "string" ? { kronikaVersion: catalog["kronika_version"] } : {}),
    ...(typeof catalog?.["kronika_build"] === "string" ? { kronikaBuild: catalog["kronika_build"] } : {}),
  }
}

export async function loadTimelineLanes(
  timeline: Pick<TimelineData, "hour" | "segments">,
  signal: AbortSignal,
  visibleRange: TimelineRange | null = null,
): Promise<TimelineLanes> {
  const fixture = bundledFixtureHour(timeline.hour)
  if (fixture !== null) return { contexts: [], points: fixture.lanePoints }
  const window = timelineWindow(timeline.hour, visibleRange)
  const query = new URLSearchParams({
    from: String(window.from),
    to: String(window.toExclusive - 1),
    part: "lanes",
    segments: timeline.segments.map((segment) => segment.id).join(","),
  })
  const active = timeline.segments.filter((segment) => segment.activeWalPosition !== undefined)
  if (active.length > 1) throw new Error("hour base has more than one active segment")
  const pinned = active[0]
  if (pinned?.activeWalPosition !== undefined) {
    query.set("active", `${pinned.id},${pinned.activeWalPosition}`)
  }
  const records = await request(`/api/hour?${query}`, signal)
  const contexts: LaneContext[] = []
  const points: LanePoint[] = []
  for (const record of records) {
    if (record.record === "lane_context") {
      const seconds = record.postgresql_interval_seconds
      const environment = record.environment
      contexts.push({
        segmentId: requiredText(record.segment_id, "lane context segment id"),
        postgresqlIntervalSeconds: seconds === null ? null : integer(seconds, "PostgreSQL interval"),
        osEnabled: typeof record.os_enabled === "boolean" ? record.os_enabled : null,
        postgresqlProcessesShared: record.postgresql_processes_shared === true,
        environment: typeof environment === "number" && Number.isSafeInteger(environment) ? environment : null,
      })
    } else if (record.record === "lane") {
      points.push({
        segmentId: requiredText(record.segment_id, "lane segment id"),
        lane: requiredText(record["lane"], "lane name"),
        ...(record.device === undefined ? {} : { device: laneDevice(record.device) }),
        ...(record.locks === undefined ? {} : { locks: laneLocks(record.locks) }),
        timestamp: integer(record.ts, "lane timestamp"),
        value: record.value === null ? null : finiteNumber(record.value, "lane value"),
      })
    }
  }
  return { contexts, points }
}

function laneDevice(stored: unknown): DiskIdentity {
  const device = stored as Record<string, unknown>
  return { major: integer(device.major, "device major"), minor: integer(device.minor, "device minor"), name: device.name === null ? null : requiredText(device.name, "device name"), scope: device.scope === null ? null : integer(device.scope, "device scope") }
}

function laneLocks(stored: unknown): LockGraph {
  const graph = stored as Record<string, unknown>
  return { waiting: integer(graph.waiting, "waiting PIDs"), blockers: integer(graph.blockers, "blocking PIDs"), prepared: graph.prepared === true }
}

function timelineWindow(hour: number, visibleRange: TimelineRange | null): TimelineRange {
  const from = Math.max(hour, visibleRange?.from ?? hour)
  const toExclusive = Math.min(hour + 3_600_000_000, visibleRange?.toExclusive ?? hour + 3_600_000_000)
  if (from >= toExclusive) throw new Error("timeline hour is outside the visible report range")
  return { from, toExclusive }
}

export function withTimelineLanes(base: HourData, lanes: TimelineLanes): HourData {
  return hourData({
    sections: { ...base.sections, [HEALTH]: healthRows(base.points, lanes.contexts) },
    rateColumns: base.rateColumns,
    snapshotRows: base.snapshotRows,
    availableSections: base.availableSections,
    syntheticDemo: base.syntheticDemo === true,
    postgresqlConfigured: base.postgresqlConfigured === true,
    postgresqlPresent: base.postgresqlPresent === true,
    points: base.points,
    lanePoints: lanes.points,
    laneContexts: lanes.contexts,
    findings: base.findings,
    findingGroups: base.findingGroups,
  })
}

export function laneRow(
  record: Record<string, unknown>,
  segmentId: string,
  layouts: ReadonlyMap<string, RowLayout>,
): DataRow | null {
  const typeId = requiredText(record.type_id, "row type_id")
  const layout = layouts.get(typeId)
  const logicalName = layout?.logicalName ?? logicalNameForTypeId(typeId)
  const values = record.values
  if (layout === undefined || logicalName === null || !Array.isArray(values)) return null
  return {
    segmentId,
    logicalName,
    typeId,
    ordinal: requiredText(record.ordinal, "row ordinal"),
    timestamp: integer(record.timestamp, "row timestamp"),
    values: rowValues(layout.columns, values),
    ...(record.break_before === true ? { breakBefore: true } : {}),
  }
}

export function healthRows(points: readonly Point[], contexts: readonly LaneContext[] = []): readonly DataRow[] {
  const healthPoints = new Map<string, Point>()
  for (const point of points) {
    if (!HEALTH_SERIES.has(point.series)) continue
    const key = `${point.segmentId}:${point.timestamp}:${point.series}`
    if (!healthPoints.has(key) || point.value === null) healthPoints.set(key, point)
  }
  const stored = [...healthPoints.values()]
  const segmentOrder = new Map<string, number>()
  for (const point of stored) {
    if (!segmentOrder.has(point.segmentId)) segmentOrder.set(point.segmentId, segmentOrder.size)
  }
  const postgresIntervals = new Map(contexts.flatMap((context) => {
    const interval = context.postgresqlIntervalSeconds === null
      ? Number.NaN
      : context.postgresqlIntervalSeconds * 1_000_000
    return Number.isSafeInteger(interval) && interval >= 0 ? [[context.segmentId, interval] as const] : []
  }))
  const postgresSegments = new Set(stored.filter((point) => point.series === "postgres_health").map((point) => point.segmentId))
  const osSegments = new Set(stored.filter((point) => point.series === "os_health").map((point) => point.segmentId))
  const postgres = stored.filter((point) => point.series === "postgres_health")
    .sort((left, right) => left.timestamp - right.timestamp
      || (segmentOrder.get(left.segmentId) ?? 0) - (segmentOrder.get(right.segmentId) ?? 0))
  const evaluation = new Map<string, Point>()
  for (const point of stored) {
    if (point.series !== "overall_health") continue
    evaluation.set(`${point.segmentId}:${point.timestamp}`, point)
  }
  return [...evaluation.values()]
    .sort((left, right) => left.timestamp - right.timestamp
      || (segmentOrder.get(left.segmentId) ?? 0) - (segmentOrder.get(right.segmentId) ?? 0))
    .map((overall) => {
      const { segmentId, timestamp } = overall
      const at = (series: string) => healthPoints.get(`${segmentId}:${timestamp}:${series}`)
      const os = at("os_health")
      const values: Record<string, Cell> = {}
      values.overall_health = overall.value
      if (osSegments.has(segmentId)) values.os_health = os?.value ?? null
      if (postgresSegments.has(segmentId)) {
        const exact = at("postgres_health")
        const currentOrder = segmentOrder.get(segmentId) ?? Number.MAX_SAFE_INTEGER
        const latest = postgres.filter((point) => point.timestamp <= timestamp
          && (segmentOrder.get(point.segmentId) ?? Number.MAX_SAFE_INTEGER) <= currentOrder).at(-1)
        const interval = postgresIntervals.get(segmentId)
        const fresh = latest !== undefined && interval !== undefined && timestamp - latest.timestamp <= interval
        values.postgres_health = exact === undefined
          ? overall.value !== null || (os?.value === null && fresh) ? latest?.value ?? null : null
          : exact.value
      }
      return {
        segmentId,
        logicalName: HEALTH,
        typeId: overall.typeId,
        ordinal: `${segmentId}:${timestamp}`,
        timestamp,
        values,
      }
    })
}

const HEALTH_SERIES = new Set(["overall_health", "os_health", "postgres_health"])

const HEALTH = "health"

function isFindingRecord(record: Record<string, unknown>): boolean {
  return record.record === "finding"
    && (record["kind"] === "known_bad" || record["kind"] === "spike" || record["kind"] === "event")
}

function indexPoint(record: Record<string, unknown>, segmentId: string, logicalName: string): Point {
  const typeId = requiredText(record.type_id, "point type_id")
  return {
    segmentId,
    logicalName: logicalNameForTypeId(typeId) ?? logicalName,
    typeId,
    series: requiredText(record["series"], "point series"),
    timestamp: integer(record.ts, "point timestamp"),
    identity: cellRecord(record.identity),
    value: record.value === null ? null : finiteNumber(record.value, "point value"),
  }
}

function indexFinding(record: Record<string, unknown>, segmentId: string, logicalName: string): Finding {
  const typeId = requiredText(record.type_id, "finding type_id")
  return {
    segmentId,
    logicalName: typeof record.logical_name === "string"
      ? record.logical_name
      : logicalNameForTypeId(typeId) ?? logicalName,
    kind: record["kind"] as Finding["kind"],
    typeId,
    timestamp: integer(record.ts, "finding timestamp"),
    category: typeof record["category"] === "number" ? record["category"] : null,
    rowOrdinal: requiredText(record.row_ordinal, "finding row ordinal"),
    fieldOrdinal: integer(record.field_ordinal, "finding field ordinal"),
  }
}

function catalogSegments(records: readonly Record<string, unknown>[]): readonly Segment[] {
  return records.filter(
    (record) => record.record === "finished_segment" || record.record === "active_segment",
  ) as unknown as readonly Segment[]
}

function activePosition(segment: Segment): string {
  const cursor = segment.cursor
  if (cursor === undefined || cursor.segment_id !== segment.id
    || typeof cursor.wal_position !== "string" || !/^\d+$/.test(cursor.wal_position)) {
    throw new Error(`active segment ${segment.id} cursor is invalid`)
  }
  return cursor.wal_position
}

function sourceConfigured(header: Record<string, unknown> | undefined, name: string): boolean {
  const families = header?.source_families
  return Array.isArray(families) && families.some((family) => family !== null
    && typeof family === "object"
    && (family as { readonly name?: unknown }).name === name
    && (family as { readonly configured?: unknown }).configured === true)
}

function sourceMetricsPresent(header: Record<string, unknown> | undefined, name: string): boolean {
  const families = header?.source_families
  return Array.isArray(families) && families.some((family) => family !== null
    && typeof family === "object"
    && (family as { readonly name?: unknown }).name === name
    && (family as { readonly metrics_present?: unknown }).metrics_present === true)
}

function segmentSectionNames(segment: Segment): string[] {
  const present = new Set(segment["sections"].flatMap((section) =>
    section.logical_name !== null && UI_SECTION_NAME_SET.has(section.logical_name) ? [section.logical_name] : [],
  ))
  return UI_SECTION_NAMES.filter((name) => present.has(name))
}

function availableSectionNames(segments: readonly Segment[]): string[] {
  const present = new Set(segments.flatMap(segmentSectionNames))
  if ([...present].some((name) => name.startsWith("os_"))) present.add("health")
  return [...UI_SECTION_NAMES, "health"].filter((name) => present.has(name))
}
