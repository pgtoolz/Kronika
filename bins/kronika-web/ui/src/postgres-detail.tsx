import { Copy } from "lucide-react"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { acceptResponse, loadSnapshot, type DataRow, type LaneContext, type SegmentBound } from "./api"
import { buildMetricSamples } from "./chart"
import { copyText } from "./clipboard"
import { DetailList, DetailRow } from "./detail-list"
import { PlanStatementPanel, StatementPlansPanel } from "./detail-plans"
import { ProcessFacts } from "./detail-process"
import { useDisplayTime } from "./display-time-context"
import { detailValueRoleForColumn, EstimatedRows, unit, type EntityColumn } from "./entity-table"
import { LabelHelp, type Translate } from "./help"
import { InspectorChartPortal, InspectorRelatedPortal } from "./inspector"
import { asNumber, compact, humanBytes, humanDuration, humanPercent, identifier, measure, rawText, value, type Locale } from "./model"
import { usePlanQueryText } from "./plan-query"
import { PlanView, QueryView } from "./plan-view"
import {
  chartableColumn,
  chartFormat,
  chartPointValue,
  chartScale,
  chartUnit,
  columnDenominator,
  durationKind,
  rowKey,
  sectionName,
} from "./postgres-columns"
import { chartColumnAvailable, denseHistoryFields, identityFields, sameEntity, usePostgresMetricHistory } from "./postgres-history"
import { SeriesChart } from "./series-chart"
import { postgresProcessesShared } from "./source-availability"
import { plansForStatement, statementsForActivity, statementsForPlan, type RelatedNavigation } from "./statement-navigation"

export function PgDetail({ allRows, contexts, columns, cursor, historyField, historyRevision, hour, locale, onCursor, onRelated, prelude, row, section, segments = NO_SEGMENTS, t }: { readonly allRows: readonly DataRow[]; readonly contexts: readonly LaneContext[]; readonly columns: readonly EntityColumn[]; readonly cursor: number; readonly historyField: string | null; readonly historyRevision: number; readonly hour: number; readonly locale: Locale; readonly onCursor: (timestamp: number) => void; readonly onRelated?: ((target: RelatedNavigation) => void) | undefined; readonly prelude?: ReactNode | undefined; readonly row: DataRow; readonly section: string; readonly segments?: readonly SegmentBound[] | undefined; readonly t: Translate }) {
  const entityRows = useMemo(() => allRows.filter((candidate) => sameEntity(candidate, row, section)), [allRows, row, section])
  const localHistoryRows = useMemo(() => [...entityRows.filter((candidate) => rowKey(candidate) !== rowKey(row)), row], [entityRows, row])
  const dense = section === "pg_stat_statements" || section === "pg_store_plans"
  // Backend age is a slope-1 derived series, so it is not charted.
  const chartColumns = useMemo(() => columns.filter((column) => column.field !== "backend_age_ms" && chartableColumn(column)
    && (dense ? denseHistoryFields(row.typeId, column.field).length !== 0 : chartColumnAvailable(section, entityRows, column))), [columns, dense, entityRows, row.typeId, section])
  const preferredField = chartColumns.some(({ field }) => field === historyField) ? historyField : chartColumns[0]?.field ?? null
  const chartFields = chartColumns.map(({ field }) => field).join("\u0000")
  const [metricField, setMetricField] = useState(preferredField)
  useEffect(() => {
    setMetricField((current) => current !== null && chartFields.split("\u0000").includes(current) ? current : preferredField)
  }, [chartFields, preferredField])
  const activeMetricField = chartColumns.some(({ field }) => field === metricField) ? metricField : preferredField
  const historyColumn = chartColumns.find((column) => column.field === activeMetricField)
  const loadedHistory = useMemo(() => activeMetricField === null ? [] : buildMetricSamples(
    localHistoryRows,
    (candidate) => Object.hasOwn(candidate.values, activeMetricField) ? chartPointValue(value(candidate, activeMetricField), historyColumn) : undefined,
  ), [activeMetricField, historyColumn, localHistoryRows])
  const exactHistory = usePostgresMetricHistory(row, section, historyColumn, hour, historyRevision)
  const history = exactHistory.value?.length ? exactHistory.value : loadedHistory
  const textField = section === "pg_store_plans" ? "plan" : "query"
  const wholeText = useWholeText(row, section, textField)
  const exactText = wholeText?.trim() || null
  const planTarget = section === "pg_store_plans" ? statementsForPlan(row) : null
  const activityTarget = section === "pg_stat_activity" ? statementsForActivity(row) : null
  const statementTarget = section === "pg_stat_statements" ? plansForStatement(row) : null
  const backendPid = section === "pg_stat_activity" && postgresProcessesShared(contexts, row.segmentId) ? asNumber(value(row, "pid")) : null
  const [backendProcess, setBackendProcess] = useState<DataRow | null | undefined>(undefined)
  useEffect(() => {
    setBackendProcess(undefined)
    if (backendPid === null) return undefined
    const controller = new AbortController()
    acceptResponse(
      loadSnapshot(row.segmentId, cursor, [{ section: "os_process" }], controller.signal, undefined, { filters: { pid: String(backendPid) } }),
      controller.signal,
      (loaded) => setBackendProcess(loaded.sections.os_process?.[0] ?? null),
      () => setBackendProcess(null),
    )
    return () => controller.abort()
  }, [backendPid, cursor, row.segmentId])
  const fields = columns.filter((column) => column.field !== textField)
  const detailValue = (column: EntityColumn) => {
    if (section === "pg_stat_activity" && column.field === "query_id" && activityTarget !== null) {
      return <button aria-label={t("pg.related.open_statements", { id: activityTarget.queryId ?? "" })} className="cursor-pointer border-0 bg-transparent p-0 text-accent3 underline decoration-dotted underline-offset-2" onClick={() => onRelated?.(activityTarget)} type="button">{rawText(value(row, "query_id"))}</button>
    }
    return column.render === undefined ? display(value(row, column.field), column, locale, t) : column.render(row)
  }
  const session = section === "pg_stat_activity"
  const sqlDetail = session || section === "pg_stat_statements"
  const shown = fields.filter((column) => (column.available?.(row) ?? true) && told(value(row, column.field)))
  const facts = (items: readonly EntityColumn[]) => <DetailList>{items.map((column) => <DetailRow field={column.field} key={column.field}
    term={<>{t(column.label)}{column.help && <LabelHelp iconOnly helpKey={column.help} labelKey={column.label} t={t} />}</>}
    valueRole={detailValueRoleForColumn(column)}>{detailValue(column)}</DetailRow>)}</DetailList>
  const activityFields = ["state", "wait_event_type", "wait_event", "state_duration_ms", "query_duration_ms", "transaction_duration_ms"]
  const statementIdentity = ["datname", "usename", "dbid", "userid", "toplevel"]
  const queryId = session ? "query_id" : "queryid"
  const contextFields = shown.filter(({ field }) => field !== queryId && (session ? !activityFields.includes(field) : statementIdentity.includes(field)))
  const queryBlock = exactText !== null && <section className="query-block">
    <span>{t("pg.query.label")}
      <button aria-label={t("common.raw")} title={t("common.raw")} className="query-copy" onClick={() => void copyText(exactText, t("clipboard.manual"))} type="button"><Copy aria-hidden="true" size={14} /></button>
    </span>
    <pre data-testid="pg-exact-query">{exactText}</pre>
  </section>
  return <aside className={sqlDetail ? "pg-detail pg-detail--session" : "pg-detail"} data-testid="pg-detail">
    {!sqlDetail && <header className="pg-detail-head"><div className="min-w-0 flex-1"><span>{section === "pg_stat_progress_vacuum" ? section : t(`pg.section.${sectionName(section)}`)}</span><h2>{detailTitle(row, section, t)}</h2></div><div className="flex min-w-0 flex-none items-center gap-1.5">{section === "pg_store_plans" && <button className="min-h-7 cursor-pointer rounded-[var(--radius-sm)] border border-line3 bg-s2 px-2 text-xs font-medium text-accent3 transition-colors hover:bg-s3 disabled:cursor-not-allowed disabled:text-fg4" disabled={planTarget === null} onClick={() => { if (planTarget !== null) onRelated?.(planTarget) }} title={planTarget === null ? t("pg.plan.query_unavailable") : undefined} type="button">{t("pg.plan.open_query")}</button>}</div></header>}
    {prelude}
    {activeMetricField !== null && historyColumn !== undefined && <InspectorChartPortal identity={`pg:${section}:history`}><section className="process-history pg-metric-history grid min-w-0 gap-[7px]">
      <div aria-label={t("system.history")} className="history-selector flex max-w-full gap-[5px] overflow-x-auto p-px pb-[3px] [scrollbar-width:thin]" role="group">{chartColumns.map((column) => <button aria-pressed={activeMetricField === column.field} className="min-h-[28px] flex-none cursor-pointer rounded-[var(--radius-xs)] border border-line3 bg-s2 px-2 py-1 text-xs text-fg2 transition-colors hover:bg-s3 aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-fg" data-testid={`pg-chart-${column.field}`} key={column.field} onClick={() => setMetricField(column.field)} type="button">{t(column.label)}</button>)}</div>
      <SeriesChart cursor={cursor} durationAxis={durationKind(historyColumn.kind)} helpKey={historyColumn.help ?? "chart.metric.help"} hour={hour} labelKey={historyColumn.label} locale={locale} format={chartFormat(historyColumn.kind, columnDenominator(historyColumn, t))} onCursor={onCursor} points={history} scale={chartScale(historyColumn)} status={exactHistory.status} t={t} tickFormat={chartFormat(historyColumn.kind, columnDenominator(historyColumn, t))} unit={chartUnit(historyColumn, t("unit.per_second"))} />
    </section></InspectorChartPortal>}
    {sqlDetail ? <div className="session-grid">
      <section className="session-facts">
        <h3>{t(session ? "pg.section.activity" : "pg.statement.metrics")}</h3>
        {facts(session
          ? activityFields.flatMap((name) => shown.filter((column) => column.field === name))
          : shown.filter(({ field }) => field !== queryId && !statementIdentity.includes(field)))}
      </section>
      <div className="session-query">
        {queryBlock}
        {facts(shown.filter((column) => column.field === queryId))}
        {session ? <button className="session-statement" data-testid="pg-activity-related-statements" disabled={activityTarget === null}
          onClick={() => { if (activityTarget !== null) onRelated?.(activityTarget) }}
          title={activityTarget === null ? t("pg.activity.statements_unavailable") : t("pg.activity.open_statements", { query: activityTarget.queryId ?? "—" })} type="button">
          {t("pg.activity.open_sql")} →
        </button> : <button className="session-statement" data-testid="pg-statement-related-plans" disabled={statementTarget === null}
          onClick={() => { if (statementTarget !== null) onRelated?.(statementTarget) }} type="button">
          {t("pg.statement.open_plans")} →
        </button>}
        {session && activityTarget === null && <p data-testid="pg-activity-statements-unavailable">{t("pg.activity.statements_unavailable")}</p>}
      </div>
      <section>
        <h3>{t(session ? "pg.activity.connection" : "pg.lens.identity")}</h3>
        {facts(contextFields)}
      </section>
    </div> : <>
      {section === "pg_store_plans"
        ? <PlanTextBlocks cursor={cursor} plan={wholeText} revision={historyRevision} row={row} segments={segments} t={t} />
        : queryBlock}
      {facts(shown)}
    </>}
    {backendPid !== null && <InspectorRelatedPortal id="os_process" identity={`backend:${rowKey(row)}`} label={t("pg.related.process_tab")}>
      <ProcessFacts locale={locale} process={backendProcess} processTime={backendProcess?.timestamp ?? null} t={t} />
    </InspectorRelatedPortal>}
    {statementTarget !== null && onRelated !== undefined && <InspectorRelatedPortal id="pg_store_plans" identity={`statement:${rowKey(row)}`} label={t("pg.section.plans")}>
      <StatementPlansPanel cursor={cursor} expression={statementTarget.expression} locale={locale} onRelated={onRelated} segments={segments} t={t} />
    </InspectorRelatedPortal>}
    {planTarget !== null && onRelated !== undefined && <InspectorRelatedPortal id="pg_stat_statements" identity={`plan:${rowKey(row)}`} label={t("pg.section.statements")}>
      <PlanStatementPanel cursor={cursor} locale={locale} onRelated={onRelated} segments={segments} t={t} target={planTarget} />
    </InspectorRelatedPortal>}
  </aside>
}

export const NO_SEGMENTS: readonly SegmentBound[] = []

function PlanTextBlocks({ cursor, plan, revision, row, segments, t }: { readonly cursor: number; readonly plan: string | null; readonly revision: number; readonly row: DataRow; readonly segments: readonly SegmentBound[]; readonly t: Translate }) {
  const query = usePlanQueryText(row, cursor, segments, revision)
  return <>
    <QueryView {...query} t={t} />
    <PlanView raw={plan} t={t} />
  </>
}

function useWholeText(row: DataRow, section: string, field: string): string | null {
  const shown = rawText(value(row, field))
  const [whole, setWhole] = useState<string | null>(null)
  useEffect(() => {
    setWhole(null)
    if (shown === null) return
    const controller = new AbortController()
    const filters = Object.fromEntries(identityFields(section, row.typeId)
      .map((name) => [name, rawText(value(row, name)) ?? ""]))
    acceptResponse(loadSnapshot(
      row.segmentId,
      row.timestamp,
      [{ section, fields: [field], typeId: row.typeId }],
      controller.signal,
      undefined,
      { filters, typeId: row.typeId, fullText: true },
    ), controller.signal, (data) => {
      const text = rawText(value(data.sections[section]?.[0] ?? row, field))
      if (text !== null) setWhole(text)
    })
    return () => controller.abort()
  }, [field, row, section, shown])
  return whole ?? shown
}

function told(cell: ReturnType<typeof value>): boolean {
  if (cell === null) return false
  return rawText(cell)?.trim() !== ""
}

export function detailTitle(row: DataRow, section: string, t: Translate): string {
  if (section === "pg_stat_activity" || section === "pg_stat_progress_vacuum" || section === "pg_locks") return t("pg.detail.pid", { pid: identifier(value(row, "pid")) })
  if (section === "pg_stat_statements") return t("pg.detail.query", { id: identifier(value(row, "queryid")) })
  if (section === "pg_store_plans") return t("pg.detail.plan", { id: identifier(value(row, "planid")) })
  if (section === "pg_stat_io") return ["backend_type", "object", "context"].flatMap((field) => rawText(value(row, field)) ?? []).join(" · ")
  if (section === "pg_prepared_xacts") return rawText(value(row, "datname")) ?? t("common.unavailable")
  return rawText(value(row, "datname")) ?? identifier(value(row, "datid"))
}

export function display(cell: ReturnType<typeof value>, column: EntityColumn, locale: Locale, t: Translate): ReactNode {
  if (cell === null) return "—"
  if (column.kind === "estimated_rows") return <EstimatedRows cell={cell} locale={locale} t={t} />
  if (column.field === "xid_age" || column.field === "mxid_age") return <span title={String(cell)}>{compact(asNumber(cell)!, locale)}</span>
  if (column.kind === "timestamp") {
    const timestamp = asNumber(cell)
    return timestamp === null ? "—" : <TimestampValue t={t} timestamp={timestamp} />
  }
  if (column.kind === "id") return rawText(cell) ?? "—"
  const per = t("unit.per_second")
  const number = asNumber(cell)
  const scaled = column.valueScale === null || column.valueScale !== undefined && number === null
    ? null
    : column.valueScale === undefined ? cell : number! * column.valueScale
  if (column.kind === "bytes") {
    const output = humanBytes(scaled, locale, columnDenominator(column, t))
    return <span title={output}>{output}</span>
  }
  if (column.kind === "kib") return unit(humanBytes(asNumber(cell) === null ? null : (asNumber(cell) ?? 0) * 1024, locale), column.rate, per)
  if (column.kind === "milliseconds" || column.kind === "duration") return humanDuration(cell, locale, "milliseconds", columnDenominator(column, t))
  if (column.kind === "microseconds") return humanDuration(cell, locale, "microseconds", columnDenominator(column, t))
  if (column.kind === "percent") return humanPercent(cell, locale, column.rate === true ? per : "")
  if (column.kind === "boolean" && typeof cell === "boolean") return locale === "ru" ? cell ? "да" : "нет" : String(cell)
  if (typeof cell === "number") return measure(cell, locale, unit("", column.rate, per))
  return rawText(cell) ?? "—"
}

function TimestampValue({ t, timestamp }: { readonly t: Translate; readonly timestamp: number }) {
  const time = useDisplayTime()
  return <span className="inline-flex items-center gap-[5px]"><span>{time.timestamp(timestamp)}</span><button aria-label={t("common.raw")} className="inline-flex cursor-pointer items-center justify-center border border-line4 bg-transparent px-[3px] py-0.5 text-accent3" onClick={() => void copyText(String(timestamp), t("clipboard.manual"))} type="button"><Copy aria-hidden="true" size={12} /></button></span>
}
