import { useEffect, useMemo, useState, type ReactNode } from "react"
import { fieldNameForLocator, type DataRow, type Finding, type HourData, type SegmentBound, type SnapshotRows } from "./api"
import { useCursorNavigation } from "./cursor-navigation"
import { createDisplayTimeFormatter, type DisplayTimeFormatter } from "./display-time"
import { useDisplayTime } from "./display-time-context"
import { contextMatches, contextualRows, type EntityContext } from "./entity-context"
import { EntityTable, filterTableRows, type EntityColumn, type TableOrder } from "./entity-table"
import type { Translate } from "./help"
import { InspectorPortal } from "./inspector"
import { identifier, snapshot, value, type Locale } from "./model"
import { findingHistoryField, lockRowLabel, rowKey, sectionName } from "./postgres-columns"
import { detailTitle, NO_SEGMENTS, PgDetail } from "./postgres-detail"
import { selectedEntity } from "./postgres-history"
import { filterLockForest } from "./postgres-locks"
import { decoratePostgresIntervalRow } from "./postgres-metrics"
import type { SearchSurface } from "./search"
import type { SearchRequestState } from "./search-request"
import type { RelatedNavigation } from "./statement-navigation"
import type { TableRequestPhase } from "./table-request"

export const NO_ROWS: readonly DataRow[] = []
const NO_RATES: readonly string[] = []

export function PgEntityView({
  accessory,
  context,
  requestPhase,
  onOrder,
  order,
  columns,
  detailColumns,
  cursor,
  data,
  focus,
  finding,
  historyField,
  historyRevision,
  locale,
  onRelated,
  onPattern,
  onSelectedKey,
  pattern,
  section,
  segments,
  selectedKey,
  t,
  defaultOrder,
  densePageState,
  onLoadMore,
  onContextClear,
  onCursor,
  onRetry,
  searchRequest,
  statusRowCount,
  transformRows,
}: {
  readonly accessory?: ReactNode | undefined
  readonly context?: EntityContext | null | undefined
  readonly columns: readonly EntityColumn[]
  readonly detailColumns?: readonly EntityColumn[] | undefined
  readonly cursor: number
  readonly data: HourData
  readonly focus: DataRow | null
  readonly finding?: Finding | null
  readonly historyField: string | null
  readonly historyRevision: number
  readonly locale: Locale
  readonly onRelated?: ((target: RelatedNavigation) => void) | undefined
  readonly onSelectedKey?: ((key: string | null) => void) | undefined
  readonly section: SearchSurface
  readonly segments?: readonly SegmentBound[] | undefined
  readonly selectedKey?: string | null | undefined
  readonly requestPhase: TableRequestPhase
  readonly onOrder?: ((order: TableOrder | null) => void) | undefined
  readonly onPattern?: ((pattern: string) => void) | undefined
  readonly pattern?: string | undefined
  readonly order?: TableOrder | undefined
  readonly t: Translate
  readonly defaultOrder?: TableOrder | undefined
  readonly densePageState?: "idle" | "loading" | "error" | undefined
  readonly onLoadMore?: (() => void) | undefined
  readonly onContextClear?: (() => void) | undefined
  readonly onCursor: (timestamp: number) => void
  readonly onRetry?: (() => void) | undefined
  readonly searchRequest?: SearchRequestState | undefined
  readonly statusRowCount?: number | undefined
  readonly transformRows?: ((rows: readonly DataRow[]) => readonly DataRow[]) | undefined
}) {
  const time = useDisplayTime()
  const allRows = data.sections[section] ?? NO_ROWS
  const dense = section === "pg_stat_statements" || section === "pg_store_plans"
  const activeOrder = useMemo(() => order !== undefined && columns.some((column) => column.field === order.column && (dense ? column.sortable === true : column.sortable !== false))
    ? order
    : defaultOrder, [columns, defaultOrder, dense, order])
  const ranked = useMemo(() => dense
    ? allRows.map(decoratePostgresIntervalRow)
    : snapshot(allRows, cursor), [allRows, cursor, dense])
  const activeContext = context?.logicalName === section ? context : null
  const exactFocus = useMemo(() => focus === null || focus.logicalName !== section || (dense && pattern?.trim() !== "")
    ? null : dense ? decoratePostgresIntervalRow(focus) : focus, [dense, focus, pattern, section])
  const rows = useMemo(() => {
    const contextual = contextualRows(ranked, activeContext, exactFocus)
    return transformRows === undefined ? contextual : transformRows(contextual)
  }, [activeContext, exactFocus, ranked, transformRows])
  const rates = data.rateColumns[section] ?? NO_RATES
  const visibleColumns = useMemo(
    () => visibleEntityColumns(columns, rows, rates),
    [columns, rates, rows],
  )
  const visibleDetailColumns = useMemo(
    () => visibleEntityColumns(detailColumns ?? columns, rows, rates),
    [columns, detailColumns, rates, rows],
  )
  const [selected, setSelected] = useState<DataRow | null>(null)
  useEffect(() => {
    setSelected((current) => {
      if (selectedKey === undefined) return requestPhase !== "ready" && current !== null
        ? current
        : selectedEntity(rows, current, section)
      if (selectedKey === null) return null
      const exact = rows.find((row) => rowKey(row) === selectedKey)
      if (exact !== undefined) return exact
      if (requestPhase !== "ready" && current !== null) return current
      return current !== null && rowKey(current) === selectedKey
        ? selectedEntity(rows, current, section)
        : null
    })
  }, [requestPhase, rows, section, selectedKey])
  const selectedRowKey = selected === null ? null : rowKey(selected)
  const selectedHistoryField = findingHistoryField(visibleColumns, finding, historyField)
  const metadata = data.snapshotRows.find((meta) => meta.logicalName === section)
  const focusPreview = exactFocus !== null && activeContext !== null
    && (densePageState === "loading" || !ranked.some((row) => contextMatches(row, activeContext)))
    ? densePageState === "loading" ? "loading" : "outside"
    : null
  const canLoadMore = metadata?.hasMore === true && metadata.nextCursor !== null
  const displayedRows = useMemo(
    () => section === "pg_locks"
      ? filterLockForest(rows, pattern ?? "")
      : filterTableRows(rows, visibleColumns, pattern ?? "", dense, section),
    [dense, pattern, rows, section, visibleColumns],
  )
  const navigation = useCursorNavigation()
  const noMatch = section === "pg_stat_statements" && displayedRows.length === 0
    && pattern?.trim() && metadata?.from != null && metadata.to !== null
    ? <>
        <span>{t("pg.table.interval_no_match", time.range(metadata.from, metadata.to))}</span>
        {navigation !== null && <button className="cursor-pointer rounded-[var(--radius-xs)] border-0 bg-accent/10 px-2 py-1 text-xs font-medium text-accent disabled:opacity-50" data-testid="statement-next-snapshot" disabled={navigation.pending} onClick={() => navigation.step("next")} type="button">{t("pg.table.next_snapshot")} →</button>}
        {navigation?.missing === "next" && <span role="status">{t("pg.table.no_next_snapshot")}</span>}
      </>
    : undefined
  const lockWait = section === "pg_locks" ? data.lanePoints.filter((point) => point.lane === "pg_lock_waiting" && point.timestamp <= cursor).reduce<import("./api").LanePoint | null>((latest, point) => latest === null || point.timestamp > latest.timestamp ? point : latest, null) : null
  const recordedGraphAt = section === "pg_locks" && ranked.length > 0 ? Math.max(...ranked.map((row) => row.timestamp)) : null
  const snapshotStatus = section === "pg_locks"
    ? recordedGraphAt !== null ? <span>{t("pg.locks.recorded_at", { time: time.timestamp(recordedGraphAt) })}</span> : lockWait?.value !== null && lockWait?.value !== undefined && lockWait.value > 0 ? <span>{t("pg.locks.not_recorded")}</span> : undefined
    : dense
    ? tableState(metadata, statusRowCount ?? displayedRows.length, pattern, activeOrder, locale, t, time, focusPreview)
    : undefined
  const contentSized = displayedRows.length < 10 && !canLoadMore
  const paging = dense && (densePageState !== "idle" || canLoadMore)
    ? <button disabled={densePageState === "loading"} onClick={densePageState === "error" ? onRetry : onLoadMore} type="button">
      {densePageState === "loading" ? "…" : densePageState === "error" ? "↻" : "+"}
    </button>
    : undefined
  const status = historyField === null ? snapshotStatus : <>{snapshotStatus}<span>{t("system.history")}</span></>
  return <div className={`pg-entity-layout mt-2 grid min-w-0 grid-cols-[minmax(0,1fr)]${contentSized ? "" : " pg-entity-fill"}`} data-content-sized={contentSized || undefined} data-pg-section={sectionName(section)} data-testid="pg-entity-layout">
    <div className={`pg-entity-main min-w-0${contentSized ? "" : " pg-stretch"}`}>
      <EntityTable accessory={accessory} className={section === "pg_stat_statements" ? "[&_.entity-cell]:text-sm" : undefined} columns={visibleColumns} contentSized={contentSized} contextLabel={activeContext?.label} empty={t(section === "pg_locks" && recordedGraphAt === null && (lockWait?.value ?? 0) > 0 ? "pg.locks.not_recorded" : "table.no_rows")} noMatch={noMatch} filterRows={section === "pg_locks" ? filterLockForest : undefined} requestPhase={requestPhase} finding={finding} findingField={finding === null || finding === undefined ? null : fieldNameForLocator(finding)} label={t(`pg.section.${sectionName(section)}`)} locale={locale} onContextClear={onContextClear} onNearEnd={densePageState === "idle" && canLoadMore ? onLoadMore : undefined} onOrder={onOrder} onPattern={onPattern} onSelect={(row) => { setSelected(row); onSelectedKey?.(rowKey(row)) }} order={activeOrder} pattern={pattern} rowLabel={section === "pg_locks" ? (row) => lockRowLabel(row, t) : undefined} searchRequest={searchRequest} searchSurface={section} serverSorted={dense} rows={rows} selectedKey={selectedRowKey} status={status} t={t} testId={`pg-${sectionName(section)}-table`} />
      {paging !== undefined && <div className="lens-tabs max-[760px]:w-full max-[760px]:[&>button]:min-w-0 max-[760px]:[&>button]:flex-1 max-[760px]:[&>button]:px-1" data-testid="table-paging">{paging}</div>}
    </div>
    {selected !== null && <InspectorPortal identity={`postgres:${section}:${rowKey(selected)}`} onClose={() => { setSelected(null); onSelectedKey?.(null) }} title={section === "pg_stat_activity" ? `${t("pg.activity.session")} · PID ${identifier(value(selected, "pid"))}` : section === "pg_stat_statements" ? t("pg.section.statements") : detailTitle(selected, section, t)}><PgDetail allRows={allRows} contexts={data.laneContexts} columns={visibleDetailColumns} cursor={cursor} historyField={selectedHistoryField} historyRevision={historyRevision} hour={Math.floor(cursor / 3_600_000_000) * 3_600_000_000} locale={locale} onCursor={onCursor} onRelated={onRelated} row={selected} section={section} segments={segments ?? NO_SEGMENTS} t={t} /></InspectorPortal>}
  </div>
}

export function tableState(
  metadata: SnapshotRows | undefined,
  rowCount: number,
  pattern: string | undefined,
  order: TableOrder | undefined,
  locale: Locale,
  t: Translate,
  time: Pick<DisplayTimeFormatter, "range" | "timestamp"> = createDisplayTimeFormatter(locale, "browser"),
  focusPreview: "loading" | "outside" | null = null,
): ReactNode {
  const count = (value: number) => new Intl.NumberFormat(locale).format(value)
  const shown = t("pg.table.shown", { "returned": count(rowCount), "eligible": count(metadata?.eligible ?? rowCount) })
  const semanticOrder = order?.column ?? null
  const serverOrder = metadata?.orderBy.join(", ") ?? null
  const intervalTimes = metadata === undefined || metadata.from === null || metadata.to === null ? null : time.range(metadata.from, metadata.to)
  const interval = intervalTimes === null
    ? t("pg.table.interval_unavailable")
    : t("pg.table.interval", intervalTimes)
  return <>
    {focusPreview !== null && <span>{t(`pg.table.focus_${focusPreview}`)}</span>}
    {focusPreview === null && <>
      <span className="table-interval">{interval}</span>
      {pattern?.trim() && <span>{t("pg.table.filter", { pattern: pattern.trim() })}</span>}
      <span className="table-order">{semanticOrder === null || serverOrder === null
        ? t("pg.table.order_default")
        : t("pg.table.order", { semantic: t(`pg.field.${semanticOrder}.label`), physical: serverOrder, direction: t(`pg.table.${metadata?.orderDirection ?? (order?.descending === false ? "asc" : "desc")}`) })}</span>
    </>}
    <strong>{focusPreview === null ? shown : t("pg.table.focus_exact")}</strong>
  </>
}

function visibleEntityColumns(columns: readonly EntityColumn[], rows: readonly DataRow[], rates: readonly string[]): readonly EntityColumn[] {
  return columns.filter((column) => rows.some((row) => column.available?.(row) ?? Object.hasOwn(row.values, typeof column.physicalField === "string" ? column.physicalField : column.field)))
    .map((column) => column.rate === true || rates.includes(column.field) ? { ...column, rate: true } : column)
}
