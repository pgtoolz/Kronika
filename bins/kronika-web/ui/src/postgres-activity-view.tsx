import { useCallback, useState } from "react"
import type { DataRow, Finding, HourData } from "./api"
import type { EntityContext } from "./entity-context"
import type { TableOrder } from "./entity-table"
import type { Translate } from "./help"
import { asNumber, rawText, value, type Locale } from "./model"
import { decorateActivityRow } from "./postgres-activity"
import { ACTIVITY_DEFAULT_ORDER, ACTIVITY_DETAIL_COLUMNS, activityColumns, rowKey } from "./postgres-columns"
import { PgEntityView } from "./postgres-entity-view"
import type { RelatedNavigation } from "./statement-navigation"
import type { TableRequestPhase } from "./table-request"

export interface ActivityVisibility {
  readonly showIdle: boolean
  readonly showSystem: boolean
}

export function isSystemActivity(row: DataRow): boolean {
  const backendType = rawText(value(row, "backend_type"))
  return backendType !== null && backendType !== "" && backendType !== "client backend"
}

export function isIdleActivity(row: DataRow): boolean {
  return rawText(value(row, "state")) === "idle"
}

export function visibleActivityRows(
  rows: readonly DataRow[],
  visibility: ActivityVisibility,
  focus: DataRow | null = null,
): readonly DataRow[] {
  const focusKey = focus === null ? null : rowKey(focus)
  return rows
    .filter((row) => rowKey(row) === focusKey
      || (visibility.showSystem || !isSystemActivity(row))
        && (visibility.showIdle || !isIdleActivity(row)))
    .map(decorateActivityRow)
    .sort((left, right) => {
      const leftDuration = asNumber(value(left, "query_duration_ms"))
      const rightDuration = asNumber(value(right, "query_duration_ms"))
      if (leftDuration === null && rightDuration === null) {
        return (asNumber(value(right, "transaction_duration_ms")) ?? -1) - (asNumber(value(left, "transaction_duration_ms")) ?? -1)
      }
      if (leftDuration === null) return 1
      if (rightDuration === null) return -1
      return rightDuration - leftDuration
    })
}

export function ActivityView({ context, cursor, data, finding, focus, historyRevision, locale, requestPhase, onContextClear, onCursor, onRelated, onOrder, onPattern, onSelectedKey, order, pattern, selectedKey, t }: {
  readonly context: EntityContext | null
  readonly cursor: number
  readonly data: HourData
  readonly finding: Finding | null
  readonly focus: DataRow | null
  readonly historyRevision: number
  readonly locale: Locale
  readonly onContextClear: () => void
  readonly onCursor: (timestamp: number) => void
  readonly onRelated: (target: RelatedNavigation) => void
  readonly requestPhase: TableRequestPhase
  readonly onOrder: (order: TableOrder | null) => void
  readonly onPattern: (pattern: string) => void
  readonly onSelectedKey: (key: string | null) => void
  readonly order: TableOrder | undefined
  readonly pattern: string
  readonly selectedKey: string | null
  readonly t: Translate
}) {
  const [showSystem, setShowSystem] = useState(false)
  const [showIdle, setShowIdle] = useState(false)
  const columns = activityColumns(showSystem)
  const activityOrder = order !== undefined && columns.some(({ field }) => field === order.column) ? order : undefined
  const transformRows = useCallback(
    (rows: readonly DataRow[]) => visibleActivityRows(rows, { showIdle, showSystem }, focus),
    [focus, showIdle, showSystem],
  )
  const filters = <div className="activity-filters" role="group" aria-label={t("pg.section.activity")}>
      <span>{t("pg.activity.include")}</span>
        <button aria-pressed={showSystem} data-testid="activity-filter-system" onClick={() => setShowSystem((shown) => !shown)} type="button">{t("pg.activity.system")}</button>
        <button aria-pressed={showIdle} data-testid="activity-filter-idle" onClick={() => setShowIdle((shown) => !shown)} type="button">{t("pg.activity.idle")}</button>
  </div>
  return <PgEntityView accessory={filters} columns={columns} context={context} requestPhase={requestPhase} cursor={cursor} data={data} defaultOrder={ACTIVITY_DEFAULT_ORDER} detailColumns={ACTIVITY_DETAIL_COLUMNS} finding={finding} focus={focus} historyField={null} historyRevision={historyRevision} locale={locale} onContextClear={onContextClear} onCursor={onCursor} onRelated={onRelated} onOrder={onOrder} onPattern={onPattern} onSelectedKey={onSelectedKey} order={activityOrder} pattern={pattern} section="pg_stat_activity" selectedKey={selectedKey} t={t} transformRows={transformRows} />
}
