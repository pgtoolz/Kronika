import type { ReactNode } from "react"
import { fieldNameForLocator, type DataRow, type Finding } from "./api"
import type { EntityColumn, TableOrder } from "./entity-table"
import type { Translate } from "./help"
import { asNumber, humanBytes, humanDuration, humanPercent, identifier, rawText, value, type Locale } from "./model"
import { PlanSummary } from "./plan-view"
import {
  findingSemanticField,
  PG_STAT_STATEMENTS_TYPE_IDS,
  PG_STORE_PLANS_TYPE_IDS,
  physicalFields,
  type PlanLens,
  type StatementLens,
} from "./postgres-metrics"
import type { PostgresSection } from "./postgres-view"
import { plansForPlanId, plansForStatement, statementsForPlan, type RelatedNavigation } from "./statement-navigation"

export const ACTIVITY_DEFAULT_ORDER: TableOrder = { column: "query_duration_ms", descending: true }

const ACTIVITY_PID = pgId("pid", "pg.field.pid", 78, true, false)
const ACTIVITY_BACKEND_TYPE = pgExactText("backend_type", "pg.backend_type", 150, true)

export const ACTIVITY_COLUMNS: readonly EntityColumn[] = [
  ACTIVITY_PID, pgExactText("datname", "pg.datname", 94, false, false), pgExactText("usename", "pg.usename", 80, false, false), pgText("query", "pg.query", 420),
  duration("query_duration_ms", 108), duration("transaction_duration_ms", 100),
  pgExactText("state", "pg.state", 82), { ...pgExactText("wait_event_type", "pg.wait_event_type", 86), label: "pg.activity.wait_type" },
  pgExactText("wait_event", "pg.wait_event", 116), pgExactText("application_name", "pg.application_name", 112, false, false),
  pgExactText("client_addr", "pg.client_addr", 119),
]

export const ACTIVITY_DETAIL_COLUMNS: readonly EntityColumn[] = [
  ...ACTIVITY_COLUMNS, ACTIVITY_BACKEND_TYPE, pgId("leader_pid", "pg.leader_pid", 105), pgId("query_id", "pg.query_id", 150),
  pgNumber("backend_xmin_age", "pg.backend_xmin_age", 145), pgNumber("backend_xid_age", "pg.backend_xid_age", 145),
  duration("backend_age_ms", 145), duration("state_duration_ms", 155),
]

export function activityColumns(showSystem: boolean): readonly EntityColumn[] {
  return showSystem ? [ACTIVITY_PID, ACTIVITY_BACKEND_TYPE, ...ACTIVITY_COLUMNS.slice(1)] : ACTIVITY_COLUMNS
}

export const STATEMENT_COLUMNS: readonly EntityColumn[] = [
  rateNumber("calls_per_second", 120),
  rateMilliseconds("execution_ms_per_second", 165),
  { ...milliseconds("mean_exec_ms_per_call", 170), physicalField: physicalFields(PG_STAT_STATEMENTS_TYPE_IDS, "mean_exec_ms_per_call") },
  text("query", 440, true), rateNumber("rows_per_second", 120),
  rateNumber("shared_blks_hit", 145), rateNumber("shared_blks_read", 145), rateNumber("shared_blks_dirtied", 155), rateNumber("shared_blks_written", 155),
  rateNumber("local_blks_hit", 145), rateNumber("local_blks_read", 145), rateNumber("local_blks_dirtied", 155), rateNumber("local_blks_written", 155),
  rateNumber("temp_blks_read", 145), rateNumber("temp_blks_written", 155), rateBytes("wal_bytes", 145), rateNumber("wal_records", 135),
  rateNumber("wal_fpi", 160), rateNumber("wal_buffers_full", 165),
  rateMilliseconds("shared_blk_read_ms_per_second", 165), rateMilliseconds("shared_blk_write_ms_per_second", 170),
  rateMilliseconds("local_blk_read_ms_per_second", 160), rateMilliseconds("local_blk_write_ms_per_second", 165),
  rateMilliseconds("temp_blk_read_ms_per_second", 160), rateMilliseconds("temp_blk_write_ms_per_second", 165),
  rateNumber("plans"), rateMilliseconds("planning_ms_per_second", 165),
  { ...exactText("datname", 145), help: "pg.field.statement_database.help" }, exactText("usename", 130), { ...id("queryid", 155), help: "pg.field.statement_queryid.help" },
  boolean("toplevel", 105), timestamp("stats_since", 210),
]

const STATEMENT_DERIVED_COLUMNS: readonly EntityColumn[] = [
  number("rows_per_call", 130), number("blocks_per_call", 140),
  percent("hit_pct", 115), bytes("wal_per_call", 135), percent("plan_time_pct", 130),
  number("cv", 90), milliseconds("min_exec_time_ms", 125), milliseconds("max_exec_time_ms", 125),
  milliseconds("mean_exec_time_ms", 135), milliseconds("stddev_exec_time_ms", 145),
]

export const STATEMENT_LENSES: Readonly<Record<StatementLens, readonly string[]>> = {
  load: ["query", "datname", "usename", "queryid", "calls_per_second", "execution_ms_per_second", "mean_exec_ms_per_call", "rows_per_second"],
  per_call: ["query", "datname", "usename", "queryid", "mean_exec_ms_per_call", "rows_per_call", "blocks_per_call", "calls_per_second"],
  io: ["query", "datname", "usename", "queryid", "shared_blks_read", "shared_blks_hit", "hit_pct", "blocks_per_call", "shared_blks_dirtied", "shared_blks_written", "local_blks_read", "temp_blks_read", "temp_blks_written"],
  resources: ["query", "datname", "usename", "queryid", "wal_bytes", "wal_per_call", "temp_blks_written", "planning_ms_per_second", "plan_time_pct", "calls_per_second", "execution_ms_per_second"],
  stability: ["query", "datname", "usename", "queryid", "cv", "mean_exec_time_ms", "min_exec_time_ms", "max_exec_time_ms", "stddev_exec_time_ms", "calls_per_second"],
}

const PLAN_SUMMARY_COLUMN: EntityColumn = {
  available: (row) => Object.hasOwn(row.values, "plan"),
  field: "plan_summary",
  filterValue: (row) => rawText(value(row, "plan")),
  help: "pg.plan.summary.help",
  label: "pg.plan.summary.label",
  physicalField: "plan",
  render: (row) => <PlanSummary raw={rawText(value(row, "plan"))} />,
  sortable: false,
  sticky: true,
  width: 440,
}
const PLAN_QUERY_ID: EntityColumn = {
  ...id("queryid", 155),
  help: "pg.field.plan_queryid.help",
  available: (row) => row.typeId !== "1004001" && Object.hasOwn(row.values, "queryid"),
  render: (row) => row.typeId === "1004001" ? "—" : rawText(value(row, "queryid")) ?? "—",
}
const PLAN_LAST_QUERY_ID: EntityColumn = {
  ...id("queryid_stat_statements", 190),
  help: "pg.field.queryid_stat_statements.help",
  available: (row) => row.typeId === "1004001" && nonzeroId(value(row, "queryid_stat_statements")),
  render: (row) => row.typeId !== "1004001" || !nonzeroId(value(row, "queryid_stat_statements")) ? "—" : rawText(value(row, "queryid_stat_statements")) ?? "—",
}

export const PLAN_COLUMNS: readonly EntityColumn[] = [
  { ...number("calls", 120), render: (row) => rawText(value(row, "calls")) ?? "—", sortable: false },
  rateNumber("calls_per_second", 120),
  rateMilliseconds("execution_ms_per_second", 165),
  { ...milliseconds("mean_exec_ms_per_call", 170), physicalField: physicalFields(PG_STORE_PLANS_TYPE_IDS, "mean_exec_ms_per_call") },
  PLAN_SUMMARY_COLUMN, rateNumber("rows_per_second", 120),
  id("planid", 155), PLAN_QUERY_ID,
  rateNumber("shared_blks_hit", 145), rateNumber("shared_blks_read", 145), rateNumber("shared_blks_dirtied", 155), rateNumber("shared_blks_written", 155),
  rateNumber("local_blks_hit", 145), rateNumber("local_blks_read", 145), rateNumber("local_blks_dirtied", 155), rateNumber("local_blks_written", 155),
  rateNumber("temp_blks_read", 145), rateNumber("temp_blks_written", 155),
  rateMilliseconds("shared_blk_read_ms_per_second", 165), rateMilliseconds("shared_blk_write_ms_per_second", 170),
  rateMilliseconds("local_blk_read_ms_per_second", 160), rateMilliseconds("local_blk_write_ms_per_second", 165),
  rateMilliseconds("temp_blk_read_ms_per_second", 160), rateMilliseconds("temp_blk_write_ms_per_second", 165),
  rateMilliseconds("planning_ms_per_second", 165), rateNumber("slow_log_calls", 145),
  { ...exactText("datname", 145), help: "pg.field.plan_database.help" }, exactText("usename", 130),
  exactText("cmd_type", 125), PLAN_LAST_QUERY_ID,
]

const PLAN_DERIVED_COLUMNS: readonly EntityColumn[] = [
  number("rows_per_call", 130), number("blocks_per_call", 140), percent("hit_pct", 115),
  percent("plan_time_pct", 130), milliseconds("min_exec_time_ms", 125), milliseconds("max_exec_time_ms", 125),
  milliseconds("mean_exec_time_ms", 135), milliseconds("stddev_exec_time_ms", 145),
  timestamp("first_call", 190), timestamp("last_call", 190),
]

export const PLAN_LENSES: Readonly<Record<PlanLens, readonly string[]>> = {
  load: ["plan_summary", "datname", "usename", "queryid", "queryid_stat_statements", "planid", "calls_per_second", "execution_ms_per_second", "mean_exec_ms_per_call", "rows_per_second"],
  timing: ["plan_summary", "datname", "usename", "queryid", "queryid_stat_statements", "planid", "mean_exec_time_ms", "min_exec_time_ms", "max_exec_time_ms", "stddev_exec_time_ms", "calls_per_second", "first_call", "last_call"],
  io: ["plan_summary", "datname", "usename", "queryid", "queryid_stat_statements", "planid", "shared_blks_read", "shared_blks_hit", "hit_pct", "blocks_per_call", "shared_blks_dirtied", "local_blks_read", "temp_blks_read"],
  identity: ["plan_summary", "datname", "usename", "queryid", "queryid_stat_statements", "planid", "cmd_type", "calls", "calls_per_second"],
}

const STATEMENT_ALL_COLUMNS = [...STATEMENT_COLUMNS, ...STATEMENT_DERIVED_COLUMNS]
const PLAN_ALL_COLUMNS = [...PLAN_COLUMNS, ...PLAN_DERIVED_COLUMNS]

export function statementColumns(lens: StatementLens, blockSize: number | null = null, onRelated?: (target: RelatedNavigation) => void, t?: Translate): readonly EntityColumn[] {
  return relatedColumns(postgresByteColumns(columnsInOrder(STATEMENT_ALL_COLUMNS, STATEMENT_LENSES[lens]), blockSize), "statement", onRelated, t)
}

export function planColumns(lens: PlanLens, blockSize: number | null = null, onRelated?: (target: RelatedNavigation) => void, t?: Translate): readonly EntityColumn[] {
  return relatedColumns(postgresByteColumns(columnsInOrder(PLAN_ALL_COLUMNS, PLAN_LENSES[lens]), blockSize), "plan", onRelated, t)
}

function relatedColumns(columns: readonly EntityColumn[], source: "plan" | "statement", onRelated?: (target: RelatedNavigation) => void, t?: Translate): readonly EntityColumn[] {
  if (onRelated === undefined) return columns
  return columns.map((column) => {
    const target = source === "statement" && column.field === "queryid"
      ? plansForStatement
      : source === "plan" && (column.field === "queryid" || column.field === "queryid_stat_statements")
        ? statementsForPlan
        : source === "plan" && column.field === "planid" ? plansForPlanId : null
    if (target === null) return column
    const original = column.render
    return {
      ...column,
      render: (row: DataRow) => {
        const navigation = target(row)
        const output = original?.(row) ?? rawText(value(row, column.field)) ?? "—"
        if (navigation === null) return output
        const identity = navigation.queryId ?? navigation.planId ?? ""
        return <button aria-label={t?.(`pg.related.open_${navigation.section}`, { id: identity }) ?? `Open related ${navigation.section} for ${identity}`} className="max-w-full cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap border-0 bg-transparent p-0 text-left text-accent3 underline decoration-dotted underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" data-testid={`related-${column.field}`} onClick={(event) => { event.stopPropagation(); onRelated(navigation) }} type="button">{output}</button>
      },
    }
  })
}

function columnsInOrder(columns: readonly EntityColumn[], fields: readonly string[]): readonly EntityColumn[] {
  const byField = new Map(columns.map((column) => [column.field, column]))
  return fields.flatMap((field) => {
    const column = byField.get(field)
    return column === undefined ? [] : [{ ...column, sticky: field === "query" || field === "plan_summary" }]
  })
}

function lockPidCell(row: DataRow, t: Translate): ReactNode {
  const pid = identifier(value(row, "pid"))
  const depth = asNumber(value(row, "lock_tree_depth")) ?? 1
  const prefix = rawText(value(row, "lock_tree_prefix")) ?? ""
  const extraCell = value(row, "lock_tree_extra_blockers")
  const extraBlockers = Array.isArray(extraCell) ? extraCell : []
  const waitsOnPrepared = value(row, "lock_tree_waits_on_prepared") === true
  const notes = [
    ...extraBlockers.map((blocker) => `+${identifier(blocker)}`),
    ...(waitsOnPrepared ? [`+${t("pg.locks.prepared_transaction")}`] : []),
  ]
  return (
    <span className="lock-tree-cell" data-role={depth === 1 ? "root" : "waiter"} title={notes.join(" ") || undefined}>
      {prefix !== "" && <span aria-hidden="true" className="lock-tree-prefix">{prefix}</span>}
      <span aria-hidden="true" className="lock-tree-marker">{depth === 1 ? "●" : "▸"}</span>
      <span className="lock-tree-pid">{pid}</span>
      {notes.length > 0 && <span className="lock-tree-note">{notes.join(" ")}</span>}
    </span>
  )
}

function blockedByCell(row: DataRow, t: Translate): ReactNode {
  const cell = value(row, "blocked_by")
  if (!Array.isArray(cell) || cell.length === 0) return "—"
  return cell.map((blocker) => blocker === 0 ? t("pg.locks.prepared_transaction") : `PID ${identifier(blocker)}`).join(", ")
}

export function lockRowLabel(row: DataRow, t: Translate): string {
  const pid = identifier(value(row, "pid"))
  const depth = asNumber(value(row, "lock_tree_depth")) ?? 1
  const parent = asNumber(value(row, "lock_tree_parent_pid"))
  const extraCell = value(row, "lock_tree_extra_blockers")
  const extra = Array.isArray(extraCell) ? extraCell.map(identifier) : []
  const parts = [parent === null
    ? t("pg.locks.row.root", { pid })
    : t("pg.locks.row.waiter", { depth, parent, pid })]
  if (extra.length > 0) parts.push(t("pg.locks.row.extra", { pids: extra.join(", ") }))
  if (value(row, "lock_tree_waits_on_prepared") === true) parts.push(t("pg.locks.row.prepared"))
  return parts.join(". ")
}

const LOCK_COLUMN_DEFS: readonly EntityColumn[] = [
  id("pid", 190, true, false), pgExactText("datname", "pg.datname", 145, false, false), pgExactText("usename", "pg.usename", 130, false, false), pgText("query", "pg.query", 420), pgExactText("application_name", "pg.application_name", 180, false, false),
  exactText("lock_target", 260), exactText("lock_relname", 180), exactText("lock_locktype", 145), exactText("lock_mode", 180),
  pgExactText("state", "pg.state", 110), pgExactText("wait_event_type", "pg.wait_event_type", 135), pgExactText("wait_event", "pg.wait_event", 155), timestamp("waitstart", 210),
]
export function lockColumns(t: Translate): readonly EntityColumn[] {
  return LOCK_COLUMN_DEFS.map((column) => ({
    ...column,
    ...(column.field === "pid" ? { render: (row: DataRow) => lockPidCell(row, t) } : {}),
    sortable: false,
  }))
}

export function lockDetailColumns(t: Translate): readonly EntityColumn[] {
  return [
    ...lockColumns(t),
    { field: "blocked_by", help: "pg.field.blocked_by.help", kind: "id", label: "pg.field.blocked_by.label", render: (row) => blockedByCell(row, t), sortable: false, width: 220 },
  ]
}

export const LOCK_COLUMNS: readonly EntityColumn[] = lockColumns((key) => key)

export const DATABASE_COLUMNS: readonly EntityColumn[] = [
  exactText("datname", 150, true, false),
  ...[number("numbackends"), number("xact_commit"), number("xact_rollback"), number("sessions")].map(column => ({ ...column, group: "pg.group.work" })),
  ...["tup_returned", "tup_fetched", "tup_inserted", "tup_updated", "tup_deleted"].map(field => ({ ...number(field), group: "pg.group.tuples" })),
  ...[number("blks_read"), number("blks_hit"), milliseconds("blk_read_time"), milliseconds("blk_write_time")].map(column => ({ ...column, group: "pg.group.buffers" })),
  ...[number("temp_files"), bytes("temp_bytes")].map(column => ({ ...column, group: "pg.group.temp" })),
  ...[number("conflicts"), number("deadlocks"), number("frozen_xid_age", 155)].map(column => ({ ...column, group: "pg.group.conflicts" })),
]

function nonzeroId(cell: ReturnType<typeof value>): boolean {
  const id = rawText(cell)
  return id !== null && id !== "" && id !== "0"
}

export function postgresByteColumns(columns: readonly EntityColumn[], blockSize: number | null): readonly EntityColumn[] {
  return columns.map((column) => column.field === "blocks_per_call" || /(?:^|_)blks(?:_|$)/.test(column.field)
    ? { ...column, kind: "bytes", valueScale: blockSize }
    : column)
}

export function columnsFor(rows: readonly DataRow[]): readonly EntityColumn[] {
  const fields = [...new Set(rows.flatMap((row) => Object.keys(row.values)))].filter((field) => !isInternalField(field))
  return fields.map((field, index) => {
    const sample = rows.find((row) => value(row, field) !== null)
    const cell = sample === undefined ? null : value(sample, field)
    const kind: EntityColumn["kind"] = field === "pid" || field.endsWith("id") || field.endsWith("_id")
      ? "id"
      : isTimestampField(field)
        ? "timestamp"
        : field.endsWith("_time")
          ? "milliseconds"
          : field.endsWith("_us")
            ? "microseconds"
            : field.endsWith("_bytes")
              ? "bytes"
        : typeof cell === "number" ? "number" : typeof cell === "boolean" ? "boolean" : "text"
    return { field, label: field, kind, sticky: index === 0, width: kind === "text" ? 190 : kind === "timestamp" ? 210 : 135 }
  })
}

const INTERNAL_FIELDS = new Set(["ts", "ordinal", "segment_id", "type_id", "row_ordinal", "field_ordinal"])

function isInternalField(field: string): boolean {
  return INTERNAL_FIELDS.has(field)
}

export function rowKey(row: DataRow): string { return `${row.segmentId}:${row.typeId}:${row.ordinal}` }
export function isTimestampField(field: string): boolean {
  return field.endsWith("_start") || field === "state_change" || field === "waitstart" || field === "stats_reset" || field === "stats_since"
}
export function findingHistoryField(columns: readonly EntityColumn[], finding: Finding | null | undefined, fallback: string | null): string | null {
  const field = finding === null || finding === undefined ? null : fieldNameForLocator(finding)
  const semantic = finding === null || finding === undefined || field === null ? null : findingSemanticField(finding.typeId, field)
  const column = columns.find((candidate) => candidate.field === (semantic ?? field))
  return column === undefined || column.kind === "text" || column.kind === "timestamp" || column.kind === "boolean" ? fallback : column.field
}
const CHARTABLE_KINDS = new Set<EntityColumn["kind"]>(["number", "estimated_rows", "bytes", "kib", "milliseconds", "duration", "microseconds", "percent"])
export function chartableColumn(column: EntityColumn): boolean {
  return CHARTABLE_KINDS.has(column.kind)
}
export function chartScale(column: EntityColumn): "percent" | "nonnegative" {
  return column.kind === "percent" ? "percent" : "nonnegative"
}
export function chartUnit(column: EntityColumn, perSecond = "/s"): string {
  const per = column.rate === true ? perSecond : ""
  if (column.kind === "percent") return `%${per}`
  if (column.kind === "bytes" || column.kind === "kib") return ""
  if (durationKind(column.kind)) return per
  return column.rate === true ? perSecond : "count"
}
export function chartPointValue(cell: ReturnType<typeof value>, column: EntityColumn | undefined): number | null {
  const number = asNumber(cell)
  if (number === null) return null
  if (column?.valueScale === null) return null
  const scaled = column?.valueScale === undefined ? number : number * column.valueScale
  if (column?.kind === "kib") return scaled * 1024
  if (column?.kind === "microseconds") return scaled / 1_000
  return scaled
}
export function chartFormat(kind: EntityColumn["kind"], suffix = ""): ((value: number, locale: Locale) => string) | undefined {
  if (kind === "percent") return humanPercent
  if (kind === "bytes" || kind === "kib") return (value, locale) => humanBytes(value, locale, suffix)
  if (durationKind(kind)) return (value, locale) => humanDuration(value, locale, "milliseconds", suffix)
  return undefined
}

export function durationKind(kind: EntityColumn["kind"]): boolean {
  return kind === "milliseconds" || kind === "duration" || kind === "microseconds"
}

export function columnDenominator(column: Pick<EntityColumn, "field" | "rate">, t: Translate): string {
  if (column.field.endsWith("_per_call") || column.field === "blocks_per_call") return t("unit.per_call")
  return column.rate === true || column.field.endsWith("_per_second") ? t("unit.per_second") : ""
}
export function sectionName(section: string): PostgresSection {
  if (section === "pg_stat_activity") return "activity"
  if (section === "pg_stat_progress_vacuum") return "vacuum"
  if (section === "pg_stat_statements") return "statements"
  if (section === "pg_store_plans") return "plans"
  if (section === "pg_locks") return "locks"
  return "databases"
}
export function pgColumn(field: string, kind: NonNullable<EntityColumn["kind"]>, width: number, sticky = false, withHelp = true): EntityColumn {
  return { field, label: `pg.field.${field}.label`, ...(withHelp ? { help: `pg.field.${field}.help` } : {}), kind, width, sticky }
}
function text(field: string, width = 130, sticky = false, withHelp = true): EntityColumn { return pgColumn(field, "text", width, sticky, withHelp) }
function exactText(field: string, width = 130, sticky = false, withHelp = true): EntityColumn { return { ...text(field, width, sticky, withHelp), detailValueRole: "machine" } }
function number(field: string, width = 125): EntityColumn { return { ...pgColumn(field, "number", width), sortable: true } }
function id(field: string, width = 110, sticky = false, withHelp = true): EntityColumn { return { ...pgColumn(field, "id", width, sticky, withHelp), sortable: true } }
function bytes(field: string, width = 140): EntityColumn { return { ...pgColumn(field, "bytes", width), sortable: true } }
function milliseconds(field: string, width = 145): EntityColumn { return { ...pgColumn(field, "milliseconds", width), sortable: true } }
function duration(field: string, width = 145): EntityColumn { return pgColumn(field, "duration", width) }
function percent(field: string, width = 125): EntityColumn { return { ...pgColumn(field, "percent", width), sortable: true } }
function rateNumber(field: string, width = 125): EntityColumn { return { ...number(field, width), rate: true } }
function rateBytes(field: string, width = 140): EntityColumn { return { ...bytes(field, width), rate: true } }
function rateMilliseconds(field: string, width = 145): EntityColumn { return { ...milliseconds(field, width), rate: true } }
function timestamp(field: string, width = 210): EntityColumn { return { ...pgColumn(field, "timestamp", width), sortable: true } }
function boolean(field: string, width = 125): EntityColumn { return pgColumn(field, "boolean", width) }
function pgText(field: string, key: string, width = 130, sticky = false, withHelp = true): EntityColumn { return { field, label: `${key}.label`, ...(withHelp ? { help: `${key}.help` } : {}), kind: "text", width, sticky } }
function pgExactText(field: string, key: string, width = 130, sticky = false, withHelp = true): EntityColumn { return { ...pgText(field, key, width, sticky, withHelp), detailValueRole: "machine" } }
function pgNumber(field: string, key: string, width = 125): EntityColumn { return { field, label: `${key}.label`, help: `${key}.help`, kind: "number", width } }
function pgId(field: string, key: string, width = 110, sticky = false, withHelp = true): EntityColumn { return { field, label: `${key}.label`, ...(withHelp ? { help: `${key}.help` } : {}), kind: "id", width, sticky } }
