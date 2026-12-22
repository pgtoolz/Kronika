import { fixtureMatches, projectFixtureRow } from "./api-fixture"
import type { Cell, DataRow, StatementScope } from "./api-model"
import { laneRow } from "./api-timeline"
import { floorHour, integer, layoutRecord, request, requiredText, type RowLayout } from "./api-wire"
import { bundledFixtureHeatmapRecords, bundledFixtureHour, bundledFixtureRange } from "./fixture"
import type { HeatmapBand, HeatmapSummary, HeatmapView, HeatmapViewRow } from "./heatmap"
import { parseRelationLayout, parseRelationRow, relationLayoutKey, type RelationGroup, type RelationLayout } from "./postgres-relations"

export async function loadSeries(
  selectedHour: number,
  section: string,
  where: Readonly<Record<string, string>>,
  fields: readonly string[],
  signal: AbortSignal,
  typeId?: string | undefined,
  group?: RelationGroup | undefined,
  scope: StatementScope = "all",
): Promise<readonly DataRow[]> {
  signal.throwIfAborted()
  const from = floorHour(selectedHour)
  const to = from + 3_600_000_000 - 1
  if (bundledFixtureRange() !== null) {
    const rows: DataRow[] = []
    const fixture = bundledFixtureHour(from)
    if (fixture !== null) rows.push(...(fixture.sections[section] ?? []))
    return [...new Map(rows.map((row) => [`${row.segmentId}:${row.typeId}:${row.ordinal}`, row])).values()]
      .filter((row) => row.timestamp >= from && row.timestamp <= to)
      .filter((row) => row.typeId === (typeId ?? row.typeId) && fixtureMatches(row, where))
      .filter((row) => group === undefined || row.relation?.group === group)
      .map((row) => projectFixtureRow(row, fields))
  }
  const query = [
    `from=${from}`,
    `to=${to}`,
    `section=${encodeURIComponent(section)}`,
    ...fields.map((name) => `field=${encodeURIComponent(name)}`),
    ...Object.entries(where).map(([column, value]) => `where.${encodeURIComponent(column)}=${encodeURIComponent(value)}`),
    ...(typeId === undefined ? [] : [`type_id=${encodeURIComponent(typeId)}`]),
    ...(group === undefined ? [] : [`group=${group}`]),
    ...(scope === "all" ? [] : [`scope=${scope}`]),
  ].join("&")
  const records = await request(`/api/hour?${query}`, signal)
  const layouts = new Map<string, RowLayout>()
  const relationLayouts = new Map<string, RelationLayout>()
  const rows: DataRow[] = []
  let segmentId = ""
  for (const record of records) {
    const layout = layoutRecord(record)
    const relationLayout = parseRelationLayout(record)
    if (record.record === "series_segment") {
      segmentId = requiredText((record.segment as { readonly id: unknown }).id, "series segment id")
    } else if (relationLayout !== null) {
      relationLayouts.set(relationLayoutKey(relationLayout), relationLayout)
    } else if (layout !== null) {
      layouts.set(layout.typeId, layout)
    } else if (record.record === "relation") {
      const row = parseRelationRow(record, relationLayouts, segmentId, from)
      if (row === null) throw new Error("relation series row is invalid")
      rows.push(row)
    } else if (record.record === "row") {
      const row = laneRow(record, segmentId, layouts)
      if (row !== null) rows.push(row)
    }
  }
  return rows
}

export async function loadHeatmap(
  selectedHour: number,
  section: string,
  fields: readonly string[],
  columns: number,
  top: number,
  signal: AbortSignal,
  group?: readonly string[],
  scope: StatementScope = "all",
): Promise<HeatmapView> {
  signal.throwIfAborted()
  const from = floorHour(selectedHour)
  const to = from + 3_600_000_000 - 1
  const query = [
    `from=${from}`,
    `to=${to}`,
    `section=${encodeURIComponent(section)}`,
    ...fields.map((name) => `field=${encodeURIComponent(name)}`),
    `columns=${columns}`,
    `top=${top}`,
    ...(group ?? []).map((name) => `group=${encodeURIComponent(name)}`),
    ...(scope === "all" ? [] : [`scope=${scope}`]),
  ].join("&")
  const fixtureRange = bundledFixtureRange()
  const fixture = fixtureRange === null
    ? null
    : bundledFixtureHeatmapRecords(from, section, fields, columns, top, group, scope)
  if (fixtureRange !== null && fixture === null) throw new Error("bundled fixture has no Rust heatmap result")
  const path = `/api/heatmap?${query}`
  let records = fixture ?? await request(path, signal)
  if (fixture === null && records.some((record) => record.record === "heatmap" && record["summary"] === undefined)) {
    records = await request(path, signal, undefined, "reload")
  }
  const cells = (stored: unknown): (number | null)[] => Array.isArray(stored)
    ? stored.map((cell) => typeof cell === "number" && Number.isFinite(cell) ? cell : null)
    : []
  const total = (stored: unknown): number | null => typeof stored === "number" && Number.isFinite(stored) ? stored : null
  const texts = (stored: unknown): (string | null)[] => Array.isArray(stored)
    ? stored.map((entry) => entry === null || entry === undefined ? null : typeof entry === "object" ? null : String(entry))
    : []
  let cumulative = true
  let summary: HeatmapSummary | null = null
  let intervals: { start: number; end: number }[] = []
  let labelNames: string[] = []
  let entityCount = 0
  let othersCount = 0
  const rows: HeatmapViewRow[] = []
  let totalsBand: HeatmapBand = { total: null, cells: [] }
  let othersBand: HeatmapBand = { total: null, cells: [] }
  for (const record of records) {
    if (record.record === "heatmap") {
      cumulative = record["class"] === "cumulative"
      const mode = record["summary"]
      if (mode !== "mean" && mode !== "sum" && mode !== "max") throw new Error("heatmap summary is invalid")
      summary = mode
      entityCount = Number(record["entity_count"] ?? 0)
      othersCount = Number(record["others_count"] ?? 0)
      const names = Array.isArray(record["labels"])
        ? record["labels"].map((name) => requiredText(name, "heatmap label name"))
        : []
      if (new Set(names).size !== names.length) throw new Error("heatmap label names are not unique")
      labelNames = names
      intervals = Array.isArray(record["intervals"])
        ? record["intervals"].map((interval) => ({
          start: integer((interval as { readonly start: unknown }).start, "heatmap interval start"),
          end: integer((interval as { readonly end: unknown }).end, "heatmap interval end"),
        }))
        : []
    } else if (record.record === "heatmap_row") {
      const members = typeof record["members"] === "number" ? record["members"] : null
      rows.push({
        typeId: requiredText(record.type_id, "heatmap row type_id"),
        identity: texts(record["identity"]),
        labels: members === null ? namedCells(labelNames, record["labels"]) : {},
        members,
        total: total(record["total"]),
        cells: cells(record["cells"]),
      })
    } else if (record.record === "heatmap_band") {
      const band = { total: total(record["total"]), cells: cells(record["cells"]) }
      if (record["band"] === "totals") totalsBand = band
      else othersBand = band
    }
  }
  if (summary === null) throw new Error("heatmap header is missing")
  return { cumulative, summary, intervals, rows, totals: totalsBand, others: othersBand, othersCount, entityCount }
}

function namedCells(names: readonly string[], stored: unknown): Readonly<Record<string, Cell>> {
  if (!Array.isArray(stored) || stored.length !== names.length) throw new Error("heatmap row labels are invalid")
  const values = stored
  return Object.fromEntries(names.map((name, index) => [name, (values[index] ?? null) as Cell]))
}
