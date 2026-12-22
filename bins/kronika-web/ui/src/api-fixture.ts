import { snapshotOrder } from "./api-layout"
import {
  hourData,
  type Cell,
  type DataRow,
  type HourData,
  type SectionRequest,
  type SnapshotOptions,
  type SnapshotOrder,
  type SnapshotRows,
} from "./api-model"
import { floorHour } from "./api-wire"
import { bundledFixtureHour } from "./fixture"
import { decoratePostgresIntervalRow, intervalMetric, postgresIdentity, unique } from "./postgres-metrics"

export function fixtureSnapshot(
  segmentId: string,
  at: number,
  requests: readonly SectionRequest[],
  options: SnapshotOptions,
  order: SnapshotOrder | undefined,
): HourData | null {
  const fixture = bundledFixtureHour(floorHour(at))
  if (fixture === null) return null
  const grouped: Record<string, readonly DataRow[]> = {}
  const snapshotRows: SnapshotRows[] = []
  for (const request of requests) {
    const typeId = request.typeId ?? options.typeId
    const sourceRows = fixture.sections[request.section] ?? []
    let rows = sourceRows
      .filter((row) => row.segmentId === segmentId)
      .filter((row) => typeId === undefined || row.typeId === typeId)
      .filter((row) => fixtureMatches(row, options.filters ?? {}))
      .filter((row) => options.rowOrdinal === undefined
        || (row.ordinal === options.rowOrdinal && row.timestamp === at))
    if (options.rowOrdinal === undefined && rows.length !== 0) {
      const before = rows.filter((row) => row.timestamp <= at)
      rows = before.length === 0
        ? []
        : rows.filter((row) => row.timestamp === Math.max(...before.map((row) => row.timestamp)))
    }
    const eligible = rows.length
    const orderFields = snapshotOrder(request, order)
    const orderField = orderFields.find((field) => field.startsWith("derived.") || rows.some((row) => row.values[field] !== undefined))
    if (orderField !== undefined) {
      const value = (row: DataRow) => orderField.startsWith("derived.")
        ? fixtureDerivedOrderValue(row, sourceRows, orderField.slice("derived.".length))
        : row.values[orderField]
      rows = rows.slice().sort((left, right) => fixtureOrder(value(right), value(left)))
    }
    if (request.pageSize !== undefined) rows = rows.slice(0, request.pageSize)
    if (request.pageSize !== undefined && orderField !== undefined) {
      if ((request.typeId ?? options.typeId ?? rows[0]?.typeId) !== undefined) snapshotRows.push({
        logicalName: request.section,
        eligible,
        excluded: 0,
        returned: rows.length,
        hasMore: eligible > rows.length,
        truncated: eligible > rows.length,
        nextCursor: null,
        pageSize: request.pageSize,
        orderBy: [orderField.replace(/^derived\./, "")],
        orderDirection: "desc",
        from: null,
        to: rows[0]?.timestamp ?? null,
      })
    }
    const fields = request.fields
    const selected = fields === undefined
      ? rows
      : rows.map((row) => projectFixtureRow(row, fields))
    grouped[request.section] = [...(grouped[request.section] ?? []), ...selected]
  }
  return hourData({
    sections: grouped,
    rateColumns: {},
    snapshotRows,
    availableSections: unique(requests.map((request) => request.section)),
    points: [],
    lanePoints: [],
    findings: [],
    findingGroups: [],
  })
}

export function fixtureDerivedOrderValue(row: DataRow, rows: readonly DataRow[], field: string): Cell {
  if (field === "cv") return decoratePostgresIntervalRow(row).values.cv ?? null
  const identity = postgresIdentity(row.typeId)
  const before = rows
    .filter((candidate) => candidate.typeId === row.typeId && candidate.timestamp < row.timestamp
      && identity.every((name) => JSON.stringify(candidate.values[name]) === JSON.stringify(row.values[name])))
    .sort((left, right) => left.timestamp - right.timestamp)
    .at(-1)
  if (before === undefined) return null
  const values = Object.fromEntries(Object.keys(row.values).map((name) => [name, intervalMetric(before, row, name)]))
  return decoratePostgresIntervalRow({ ...row, values }).values[field] ?? null
}

export function fixtureMatches(row: DataRow, filters: Readonly<Record<string, string>>): boolean {
  return Object.entries(filters).every(([field, expected]) => fixtureText(row.values[field]) === expected)
}

function fixtureText(cell: Cell | undefined): string | null {
  return typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean"
    ? String(cell)
    : null
}

function fixtureOrder(left: Cell | undefined, right: Cell | undefined): number {
  const leftNumber = typeof left === "number" ? left : typeof left === "string" ? Number(left) : Number.NaN
  const rightNumber = typeof right === "number" ? right : typeof right === "string" ? Number(right) : Number.NaN
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber - rightNumber
  return (fixtureText(left) ?? "").localeCompare(fixtureText(right) ?? "")
}

export function projectFixtureRow(row: DataRow, fields: readonly string[]): DataRow {
  return {
    ...row,
    values: Object.fromEntries(fields.flatMap((field) => Object.hasOwn(row.values, field)
      ? [[field, row.values[field] ?? null]]
      : [])),
  }
}
