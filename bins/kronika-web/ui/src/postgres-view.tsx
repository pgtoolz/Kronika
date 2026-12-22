import { useEffect, useMemo, type ReactNode } from "react"
import { DatabasesActivity, PlansActivity, RelationsActivity, StatementsActivity } from "./activity"
import { recordedLayouts, type DataRow, type Finding, type HourData, type SegmentBound, type StatementScope } from "./api"
import type { EntityContext } from "./entity-context"
import type { TableOrder } from "./entity-table"
import type { Translate } from "./help"
import type { Locale } from "./model"
import { activityDurationHistory, activityDurationMs, transactionDurationMs } from "./postgres-activity"
import { ActivityView } from "./postgres-activity-view"
import { DATABASE_COLUMNS, lockColumns, lockDetailColumns, planColumns, postgresByteColumns, rowKey, statementColumns } from "./postgres-columns"
import { NO_ROWS, PgEntityView } from "./postgres-entity-view"
import { postgresBlockSize } from "./postgres-history"
import { buildLockForest } from "./postgres-locks"
import { planDefaultOrder, statementDefaultOrder, type PlanLens, type StatementLens } from "./postgres-metrics"
import { PostgresOverview } from "./postgres-overview"
import type { RelationGroup, RelationLens, RelationNavigation } from "./postgres-relations"
import { PostgresRelationsView } from "./postgres-relations-view"
import { PostgresSummary, usePostgresSummary, type PostgresSummarySection } from "./postgres-summary"
import { VacuumView } from "./postgres-vacuum-view"
import type { SearchRequestState } from "./search-request"
import { SectionBar } from "./section-bar"
import type { RelatedNavigation } from "./statement-navigation"
import { isKronikaMonitorStatement } from "./statement-scope"
import type { TableRequestPhase } from "./table-request"
export {
  ACTIVITY_DEFAULT_ORDER,
  ACTIVITY_COLUMNS,
  ACTIVITY_DETAIL_COLUMNS,
  activityColumns,
  STATEMENT_COLUMNS,
  STATEMENT_LENSES,
  PLAN_COLUMNS,
  PLAN_LENSES,
  statementColumns,
  planColumns,
  lockRowLabel,
  lockColumns,
  lockDetailColumns,
  LOCK_COLUMNS,
  DATABASE_COLUMNS,
  postgresByteColumns,
  columnsFor,
  isTimestampField,
  chartableColumn,
  chartScale,
  chartUnit,
  chartPointValue,
  chartFormat,
} from "./postgres-columns"
export { type ActivityVisibility, isSystemActivity, isIdleActivity, visibleActivityRows } from "./postgres-activity-view"
export { vacuumColumns, vacuumDetailColumns } from "./postgres-vacuum-view"
export {
  postgresMetricHistory,
  chartColumnAvailable,
  type PostgresMetricHistoryRequest,
  postgresMetricHistoryRequest,
  postgresMetricHistorySamples,
  denseHistoryFields,
  denseMetricHistory,
  sameEntity,
  selectedEntity,
  postgresDatabaseCount,
  postgresBlockSize,
} from "./postgres-history"
export { tableState } from "./postgres-entity-view"
export { display } from "./postgres-detail"

export type PostgresSection = "overview" | "activity" | "vacuum" | "statements" | "plans" | "locks" | "databases" | "tables" | "indexes"
export { isKronikaMonitorStatement }

function StatementMonitorScope({ checked, count, forced, onChange, t }: {
  readonly checked: boolean
  readonly count: number
  readonly forced: boolean
  readonly onChange: (checked: boolean) => void
  readonly t: Translate
}) {
  // Kronika's own statements are hidden by default. The count is the server's
  // exact number of rows the workload scope kept off the page. An explicit
  // search, entity context or opened collector row includes them and locks the
  // control, because the reader asked for exactly those rows.
  const status = forced || checked
    ? t("pg.statements.monitor_queries.shown")
    : t("pg.statements.monitor_queries.hidden", { count: String(count) })
  return <label className={`inline-flex min-h-7 min-w-0 max-w-full items-center gap-x-1.5 rounded-[var(--radius-sm)] px-1.5 text-[12px] leading-normal text-fg2 coarse:min-h-11 ${forced ? "cursor-default" : "cursor-pointer hover:bg-s3"}`} data-forced={forced || undefined} data-testid="statement-monitor-scope" title={forced ? t("pg.statements.monitor_queries.forced") : undefined}>
    <input aria-label={t("pg.statements.monitor_queries.toggle")} checked={forced || checked} className="flex-none accent-accent" disabled={forced} onChange={(event) => onChange(event.currentTarget.checked)} type="checkbox" />
    <span className="min-w-0 whitespace-nowrap">{t("pg.statements.monitor_queries.label")}</span>
    <span aria-live="polite" className="min-w-0 whitespace-nowrap tabular-nums text-fg4" data-testid="statement-monitor-count">{status}</span>
  </label>
}

/// The statement scope a view needs: the reader's choice, widened to every
/// statement when a search, entity context or an opened collector row would
/// otherwise lose the rows it refers to.
export function statementScopeFor({ context, focus, pattern, rows, selectedKey, show }: {
  readonly context: EntityContext | null
  readonly focus: DataRow | null
  readonly pattern: string
  readonly rows: readonly DataRow[]
  readonly selectedKey: string | null
  readonly show: boolean
}): { readonly scope: StatementScope; readonly forced: boolean } {
  const selectedMonitorQuery = selectedKey !== null
    && rows.some((row) => rowKey(row) === selectedKey && isKronikaMonitorStatement(row))
  const exactMonitorQuery = focus?.logicalName === "pg_stat_statements" && isKronikaMonitorStatement(focus)
  const forced = pattern.trim() !== ""
    || context?.logicalName === "pg_stat_statements"
    || exactMonitorQuery
    || selectedMonitorQuery
  return { scope: show || forced ? "all" : "workload", forced }
}

export { activityDurationHistory, activityDurationMs, transactionDurationMs }

const TABS: readonly { readonly id: PostgresSection; readonly sections?: readonly string[]; readonly divide?: true }[] = [
  { id: "overview" },
  { id: "activity", sections: ["pg_stat_activity"] },
  { id: "vacuum", sections: ["pg_stat_progress_vacuum"] },
  { id: "locks", sections: ["pg_locks"] },
  { id: "statements", sections: ["pg_stat_statements"] },
  { id: "plans", sections: ["pg_store_plans", "pg_store_plans_info"] },
  { divide: true, id: "databases", sections: ["pg_stat_database"] },
  { id: "tables", sections: ["pg_stat_user_tables"] },
  { id: "indexes", sections: ["pg_stat_user_indexes"] },
]

export function postgresTimelineLane(section: string): string {
  return section === "statements" || section === "plans" ? "pg_running" : section === "locks" ? "pg_lock_waiting" : section === "activity" || section === "vacuum" ? "pg_waiting" : "health"
}

export function PostgresView({
  context,
  densePageState,
  requestPhase,
  onLoadMore,
  onRetry,
  onPattern,
  pattern,
  onOrder,
  order,
  cursor,
  data,
  focus,
  focusFinding,
  historyRevision,
  hour,
  locale,
  onCursor,
  onContextClear,
  onRelated,
  onPlanLens,
  onRelationLens,
  onRelationNavigate,
  onRelationSelectedKey,
  onSelectedKey,
  onSection,
  onStatementLens,
  planLens,
  segments,
  relationFilters,
  relationLens,
  relationLevel,
  relationSelectedKey,
  searchRequest,
  section,
  selectedKey,
  statementLens,
  monitorQueries,
  onMonitorQueries,
  statementScope,
  t,
}: {
  readonly context: EntityContext | null
  readonly densePageState: "idle" | "loading" | "error"
  readonly requestPhase: TableRequestPhase
  readonly onLoadMore: () => void
  readonly onRetry: () => void
  readonly onOrder: (order: TableOrder | null) => void
  readonly onPattern: (pattern: string) => void
  readonly order: TableOrder | undefined
  readonly pattern: string
  readonly cursor: number
  readonly data: HourData
  readonly focus: DataRow | null
  readonly focusFinding: Finding | null
  readonly historyRevision: number
  readonly hour: number
  readonly locale: Locale
  readonly onCursor: (timestamp: number) => void
  readonly onContextClear: () => void
  readonly onRelated: (target: RelatedNavigation) => void
  readonly onSection: (section: PostgresSection) => void
  readonly onRelationLens: (lens: RelationLens) => void
  readonly onRelationNavigate: (navigation: RelationNavigation) => void
  readonly onRelationSelectedKey: (key: string | null) => void
  readonly onSelectedKey: (key: string | null) => void
  readonly section: PostgresSection
  readonly selectedKey: string | null
  readonly statementLens: StatementLens
  /// The reader's choice to include Kronika's own statements.
  readonly monitorQueries: boolean
  readonly onMonitorQueries: (next: boolean) => void
  /// Scope resolved by the owner of the table request; see `statementScopeFor`.
  readonly statementScope: { readonly scope: StatementScope; readonly forced: boolean }
  readonly planLens: PlanLens
  readonly segments: readonly SegmentBound[]
  readonly onStatementLens: (lens: StatementLens) => void
  readonly onPlanLens: (lens: PlanLens) => void
  readonly relationFilters: Readonly<Record<string, string>>
  readonly relationLens: RelationLens
  readonly relationLevel: RelationGroup
  readonly relationSelectedKey: string | null
  readonly searchRequest: SearchRequestState
  readonly t: Translate
}) {
  const available = (name: string) => data.availableSections.includes(name)
  const blockSize = postgresBlockSize(data.sections.pg_settings ?? [], cursor)
  const locks = useMemo(() => lockColumns(t), [t])
  const lockDetails = useMemo(() => lockDetailColumns(t), [t])
  const postgresSummary = usePostgresSummary(hour, historyRevision, statementScope.scope)
  const statementRows = data.sections.pg_stat_statements ?? NO_ROWS
  // The server keeps the collector's own statements off the page under the
  // workload scope and reports exactly how many it held back.
  const excludedMonitorQueries = data.snapshotRows.find((page) => page.logicalName === "pg_stat_statements")?.excluded ?? 0
  const summary = (summarySection: PostgresSummarySection, lens: string) => <PostgresSummary cursor={cursor} lens={lens} locale={locale} section={summarySection} state={postgresSummary} t={t} />
  useEffect(() => {
    const tab = TABS.find((candidate) => candidate.id === section)
    if (tab === undefined || tab.id === "plans" || tab.id === "vacuum" || tab.id === "tables" || tab.id === "indexes" || tab.sections === undefined || tab.sections.some(available)) return
    onSection("overview")
  }, [data.availableSections, onSection, section])
  return <>
    <SectionBar
      title={t("nav.postgresql")}
      tabs={<>{TABS.map((tab) => {
        const enabled = tab.id === "plans" || tab.id === "vacuum" || tab.id === "tables" || tab.id === "indexes" || tab.sections === undefined || tab.sections.some(available)
        return <button aria-current={section === tab.id ? "page" : undefined} className={tab.divide === true ? "ml-2 border-l border-line4" : undefined} disabled={!enabled} key={tab.id} onClick={() => { if (section !== tab.id) onOrder(null); onSection(tab.id) }} title={enabled ? undefined : t("pg.no_section_data")} type="button">
          <span>{t(`pg.section.${tab.id}`)}</span>
        </button>
      })}</>}
    />
    {section === "overview" && <PostgresOverview cursor={cursor} data={data} historyRevision={historyRevision} hour={hour} locale={locale} onCursor={onCursor} t={t} />}
    {section === "activity" && available("pg_stat_activity") && <ActivityView context={context} requestPhase={requestPhase} onContextClear={onContextClear} onCursor={onCursor} onRelated={onRelated} onOrder={onOrder} onPattern={onPattern} onSelectedKey={onSelectedKey} order={order} pattern={pattern} cursor={cursor} data={data} finding={focusFinding?.logicalName === "pg_stat_activity" ? focusFinding : null} focus={focus} historyRevision={historyRevision} locale={locale} selectedKey={selectedKey} t={t} />}
    {section === "vacuum" && <VacuumView cursor={cursor} data={data} historyRevision={historyRevision} hour={hour} locale={locale} onCursor={onCursor} onOrder={onOrder} onPattern={onPattern} onRelated={onRelated} onSelectedKey={onSelectedKey} order={order} pattern={pattern} searchRequest={searchRequest} segments={segments} selectedKey={selectedKey} t={t} />}
    {section === "statements" && <><StatementsActivity refreshRevision={historyRevision} blockSize={blockSize} cursor={cursor} hour={hour} layouts={recordedLayouts(segments, "pg_stat_statements")} locale={locale} onCursor={onCursor} onRelated={onRelated} rows={statementRows} scope={statementScope.scope} t={t} /><PostgresLensBar active={statementLens} choices={["load", "per_call", "io", "resources", "stability"]} onChange={onStatementLens} prefix="statement" summary={summary("statements", statementLens)} t={t} /><PgEntityView accessory={<StatementMonitorScope checked={monitorQueries} count={excludedMonitorQueries} forced={statementScope.forced} onChange={onMonitorQueries} t={t} />} columns={statementColumns(statementLens, blockSize, onRelated, t)} context={context} requestPhase={requestPhase} defaultOrder={{ column: statementDefaultOrder(statementLens), descending: true }} densePageState={densePageState} onContextClear={onContextClear} onCursor={onCursor} onLoadMore={onLoadMore} onRetry={onRetry} onOrder={onOrder} onPattern={onPattern} onRelated={onRelated} onSelectedKey={onSelectedKey} pattern={pattern} order={order} cursor={cursor} data={data} finding={focusFinding?.logicalName === "pg_stat_statements" ? focusFinding : null} focus={focus} historyField={statementLens === "stability" ? "cv" : "mean_exec_ms_per_call"} historyRevision={historyRevision} locale={locale} searchRequest={searchRequest} section="pg_stat_statements" segments={segments} selectedKey={selectedKey} t={t} /></>}
    {section === "plans" && available("pg_store_plans") && <PostgresLensBar active={planLens} choices={["load", "timing", "io", "identity"]} onChange={onPlanLens} prefix="plan" summary={summary("plans", planLens)} t={t} />}
    {section === "plans" && available("pg_store_plans") && <><PlansActivity refreshRevision={historyRevision} blockSize={blockSize} cursor={cursor} hour={hour} layouts={recordedLayouts(segments, "pg_store_plans")} locale={locale} onCursor={onCursor} onRelated={onRelated} rows={data.sections.pg_store_plans ?? NO_ROWS} t={t} /><PgEntityView columns={planColumns(planLens, blockSize, onRelated, t)} context={context} requestPhase={requestPhase} defaultOrder={{ column: planDefaultOrder(planLens), descending: true }} densePageState={densePageState} onContextClear={onContextClear} onCursor={onCursor} onLoadMore={onLoadMore} onRetry={onRetry} onRelated={onRelated} onOrder={onOrder} onPattern={onPattern} onSelectedKey={onSelectedKey} pattern={pattern} order={order} cursor={cursor} data={data} finding={focusFinding?.logicalName === "pg_store_plans" ? focusFinding : null} focus={focus} historyField="mean_exec_ms_per_call" historyRevision={historyRevision} locale={locale} searchRequest={searchRequest} section="pg_store_plans" segments={segments} selectedKey={selectedKey} t={t} /></>}
    {section === "plans" && !available("pg_store_plans") && <p className="m-0 border-y border-line2 bg-s1 p-[22px] text-sm text-fg3" data-testid="pg-plans-empty">{t("pg.plans.empty")}</p>}
    {section === "locks" && <PgEntityView columns={locks} context={context} detailColumns={lockDetails} requestPhase={requestPhase} onContextClear={onContextClear} onCursor={onCursor} onOrder={onOrder} onPattern={onPattern} onSelectedKey={onSelectedKey} order={order} pattern={pattern} cursor={cursor} data={data} finding={focusFinding?.logicalName === "pg_locks" ? focusFinding : null} focus={focus} historyField={null} historyRevision={historyRevision} locale={locale} section="pg_locks" selectedKey={selectedKey} t={t} transformRows={buildLockForest} />}
    {section === "databases" && <><DatabasesActivity refreshRevision={historyRevision} blockSize={blockSize} cursor={cursor} hour={hour} layouts={recordedLayouts(segments, "pg_stat_database")} locale={locale} onCursor={onCursor} onPattern={onPattern} t={t} /><div className="lensbar flex-wrap">{summary("databases", "")}</div><PgEntityView columns={postgresByteColumns(DATABASE_COLUMNS, blockSize)} context={context} requestPhase={requestPhase} onContextClear={onContextClear} onCursor={onCursor} onOrder={onOrder} onPattern={onPattern} onSelectedKey={onSelectedKey} order={order} pattern={pattern} cursor={cursor} data={data} finding={focusFinding?.logicalName === "pg_stat_database" ? focusFinding : null} focus={focus} historyField="xact_commit" historyRevision={historyRevision} locale={locale} section="pg_stat_database" selectedKey={selectedKey} t={t} /></>}
    {section === "tables" && <><RelationsActivity refreshRevision={historyRevision} blockSize={blockSize} cursor={cursor} hour={hour} layouts={recordedLayouts(segments, "pg_stat_user_tables")} level={relationLevel} locale={locale} onCursor={onCursor} onPattern={onPattern} section="pg_stat_user_tables" t={t} /><PostgresRelationsView blockSize={blockSize} cursor={cursor} data={data} requestPhase={requestPhase} densePageState={densePageState} filters={relationFilters} historyRevision={historyRevision} hour={hour} lens={relationLens} level={relationLevel} locale={locale} onCursor={onCursor} onLens={onRelationLens} onLoadMore={onLoadMore} onNavigate={onRelationNavigate} onOrder={onOrder} onPattern={onPattern} onRetry={onRetry} onSelectedKey={onRelationSelectedKey} order={order} pattern={pattern} searchRequest={searchRequest} section="pg_stat_user_tables" selectedKey={relationSelectedKey} summary={postgresSummary} t={t} /></>}
    {section === "indexes" && <><RelationsActivity refreshRevision={historyRevision} blockSize={blockSize} cursor={cursor} hour={hour} layouts={recordedLayouts(segments, "pg_stat_user_indexes")} level={relationLevel} locale={locale} onCursor={onCursor} onPattern={onPattern} section="pg_stat_user_indexes" t={t} /><PostgresRelationsView blockSize={blockSize} cursor={cursor} data={data} requestPhase={requestPhase} densePageState={densePageState} filters={relationFilters} historyRevision={historyRevision} hour={hour} lens={relationLens} level={relationLevel} locale={locale} onCursor={onCursor} onLens={onRelationLens} onLoadMore={onLoadMore} onNavigate={onRelationNavigate} onOrder={onOrder} onPattern={onPattern} onRetry={onRetry} onSelectedKey={onRelationSelectedKey} order={order} pattern={pattern} searchRequest={searchRequest} section="pg_stat_user_indexes" selectedKey={relationSelectedKey} summary={postgresSummary} t={t} /></>}
  </>
}

function PostgresLensBar<L extends string>({ active, choices, onChange, prefix, summary, t }: { readonly active: L; readonly choices: readonly L[]; readonly onChange: (lens: L) => void; readonly prefix: "statement" | "plan"; readonly summary?: ReactNode | undefined; readonly t: Translate }) {
  return <div className="tile-head pg-lens-head">
    <div className="lens-tabs max-[760px]:w-full max-[760px]:[&>button]:min-w-0 max-[760px]:[&>button]:flex-1 max-[760px]:[&>button]:px-1" role="group" aria-label={t("pg.lens.label")}>{choices.map((choice) => <button aria-pressed={active === choice} data-testid={`${prefix}-lens-${choice}`} key={choice} onClick={() => onChange(choice)} type="button">{t(`pg.lens.${choice}`)}</button>)}</div>
    <div className="ml-auto flex min-w-0 items-center">{summary}<div className="ml-auto flex items-center gap-[5px] text-xs text-fg4 [&_i]:ml-2 [&_i]:inline-block [&_i]:h-1.5 [&_i]:w-1.5 [&_i]:rounded-full" aria-label={t("pg.value.legend")}><i className="bg-ok" />{t("pg.value.good")}<i className="bg-warn" />{t("pg.value.warning")}<i className="bg-bad" />{t("pg.value.critical")}</div></div>
  </div>
}
