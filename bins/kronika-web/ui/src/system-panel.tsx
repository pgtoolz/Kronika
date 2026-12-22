import { registry } from "kronika:registry"
import { useEffect, useMemo, useState } from "react"
import { fieldNameForLocator, loadSeries, loadSnapshot, type DataRow, type Finding, type SnapshotRows } from "./api"
import { DetailList, DetailRow } from "./detail-list"
import { cellAriaValue, detailValueRoleForColumn, EntityTable, type TableOrder } from "./entity-table"
import { LabelHelp, type Translate } from "./help"
import { useHistoryRequest } from "./history-request"
import { InspectorChartPortal, InspectorPortal } from "./inspector"
import { humanBytes, measure, rawText, value, type Locale } from "./model"
import type { SearchSurface } from "./search"
import type { SearchRequestState } from "./search-request"
import { readingAt, SeriesChart } from "./series-chart"
import { cgroupTableRequest, MOUNT_INODE_PAIR_COLUMN, MOUNT_PAIR_COLUMN, type SystemEntityColumn } from "./system-catalog"
import {
  diskHistoryPoints,
  entityMetricPoints,
  entityRowKey,
  localizedSystemColumns,
  systemEntityInspectorTitle,
  systemEntityRows,
} from "./system-rows"
import {
  cgroupSelectionRequest,
  chartableEntityColumns,
  diskSelectionHistoryRequest,
  entityHistoryRequest,
  entityKeyOwnedBySection,
  entityMetricUnit,
  entityMetricValue,
  entitySelectionMatches,
  loadSelectedCgroupRow,
  sharedCgroupPath,
} from "./system-selection"
import { mountPairSeries } from "./system-topology"
import { physicalField, registryColumn } from "./system-values"
import type { TableRequestPhase } from "./table-request"
import { UPlotChart } from "./uplot-chart"

export function SystemEntityPanel({
  densePageState = "idle",
  metadata,
  segmentId,
  onLoadMore,
  onRetry,
  onOrder,
  onPattern,
  order,
  pattern,
  searchRequest,
  columns,
  diskTimes,
  contextLabel,
  cursor,
  requestPhase,
  finding,
  historyRevision,
  hour,
  label,
  locale,
  onContextClear,
  onCursor,
  onMetric,
  onSelectedKey,
  rows,
  section,
  selectedField,
  selectedKey,
  t,
}: {
  readonly densePageState?: "idle" | "loading" | "error" | undefined
  readonly metadata?: SnapshotRows | undefined
  readonly segmentId?: string | undefined
  readonly onLoadMore?: (() => void) | undefined
  readonly onRetry?: (() => void) | undefined
  readonly onOrder?: ((order: TableOrder | null) => void) | undefined
  readonly onPattern?: ((pattern: string) => void) | undefined
  readonly order?: TableOrder | undefined
  readonly pattern?: string | undefined
  readonly searchRequest?: SearchRequestState | undefined
  readonly diskTimes: readonly number[]
  readonly columns: readonly SystemEntityColumn[]
  readonly contextLabel?: string | undefined
  readonly cursor: number
  readonly finding: Finding | null
  readonly historyRevision: number
  readonly hour: number
  readonly label: string
  readonly locale: Locale
  readonly onContextClear?: (() => void) | undefined
  readonly onCursor: (timestamp: number) => void
  readonly onMetric: (field: string | null) => void
  readonly onSelectedKey: (key: string | null) => void
  readonly rows: readonly DataRow[]
  readonly requestPhase: TableRequestPhase
  readonly section: string
  readonly selectedField: string | null
  readonly selectedKey: string | null
  readonly t: Translate
}) {
  const cgroupTable = section.startsWith("os_cgroup_v2_")
  const presentedColumns = useMemo(() => localizedSystemColumns(columns, section, locale, t), [columns, locale, section, t])
  const commonPath = !cgroupTable && section.startsWith("os_cgroup_") ? sharedCgroupPath(rows) : null
  const tableColumns = presentedColumns.filter(({ detailOnly, field }) => !detailOnly && (commonPath === null || field !== "cgroup_path")).map((column) => cgroupTable ? { ...column, sortable: Object.hasOwn(cgroupTableRequest(section).order ?? {}, column.field) } : column)
  const metricColumns = useMemo(() => chartableEntityColumns(presentedColumns), [presentedColumns])
  const pageSelectedRow = selectedKey === null ? null : rows.find((row) => entitySelectionMatches(row, selectedKey)) ?? null
  const selectedRequest = cgroupTable && selectedKey !== null && pageSelectedRow === null ? cgroupSelectionRequest(selectedKey, section) : null
  const lookupKey = selectedRequest === null || segmentId === undefined ? null : JSON.stringify([segmentId, cursor, selectedKey])
  const selectedLookup = useHistoryRequest(lookupKey, historyRevision, lookupKey === null || selectedRequest === null || segmentId === undefined ? null : (signal) => loadSelectedCgroupRow(segmentId, cursor, section, selectedRequest, signal))
  const currentRow = pageSelectedRow ?? selectedLookup.value
  const [retainedDisk, setRetainedDisk] = useState<DataRow | null>(null)
  useEffect(() => {
    if (section === "os_diskstats" && currentRow !== null) setRetainedDisk(currentRow)
  }, [currentRow, section])
  const selectedRow = currentRow ?? (section === "os_diskstats" && retainedDisk !== null && selectedKey !== null && entitySelectionMatches(retainedDisk, selectedKey) ? retainedDisk : null)
  const diskMissing = section === "os_diskstats" && currentRow === null
  const diskSelection = section === "os_diskstats" && selectedKey !== null ? cgroupSelectionRequest(selectedKey, section) : null
  const selectionIdentity = selectedRow === null ? selectedKey ?? "" : entityRowKey(selectedRow)
  const groupIdentity = selectedRow === null ? null : rawText(value(selectedRow, "cgroup_identity"))
  const groupKey = !cgroupTable || selectedRow === null || groupIdentity === null || registry.find((layout) => layout.typeId === selectedRow.typeId)?.logicalName !== section ? null : JSON.stringify([selectedRow.segmentId, selectedRow.timestamp, groupIdentity])
  const groupFacts = useHistoryRequest(groupKey, historyRevision, groupKey === null || selectedRow === null || groupIdentity === null ? null : async (signal) => {
    const groupData = await loadSnapshot(selectedRow.segmentId, selectedRow.timestamp, [{ section: "os_cgroup_v2_group", pageSize: 1 }], signal, undefined, { filters: { cgroup_identity: groupIdentity } })
    const group = groupData.sections.os_cgroup_v2_group?.find((row) => row.timestamp === selectedRow.timestamp) ?? null
    const parentIdentity = rawText(value(group, "parent_identity"))
    if (group === null || parentIdentity === null) return { group, parent: null, parentResource: null }
    const parentData = await loadSnapshot(selectedRow.segmentId, selectedRow.timestamp, [{ section: "os_cgroup_v2_group", pageSize: 1 }], signal, undefined, { filters: { cgroup_identity: parentIdentity } })
    const parent = parentData.sections.os_cgroup_v2_group?.find((row) => row.timestamp === selectedRow.timestamp) ?? null
    if (parent === null) return { group, parent: null, parentResource: null }
    const device = section.endsWith("io") ? Object.fromEntries(["major", "minor"].flatMap((field) => { const stored = rawText(value(selectedRow, field)); return stored === null ? [] : [[field, stored]] })) : {}
    const resource = await loadSnapshot(selectedRow.segmentId, selectedRow.timestamp, [{ section, pageSize: 1 }], signal, undefined, { filters: { cgroup_identity: parentIdentity, ...device } })
    return { group, parent, parentResource: systemEntityRows(resource, section, selectedRow.timestamp).find((row) => row.timestamp === selectedRow.timestamp) ?? null }
  })
  const availableColumns = useMemo(() => selectedRow === null
    ? diskSelection === null ? [] : metricColumns
    : metricColumns.filter((column) => Object.hasOwn(selectedRow.values, physicalField(column, selectedRow.typeId))), [diskSelection, metricColumns, selectedRow])
  useEffect(() => {
    if (section !== "os_diskstats" && selectedKey !== null && selectedRow === null && requestPhase !== "pending" && selectedLookup.status === "ready"
      && entityKeyOwnedBySection(selectedKey, section)) onSelectedKey(null)
  }, [onSelectedKey, requestPhase, section, selectedKey, selectedRow, selectedLookup.status])
  useEffect(() => {
    if (selectedRow === null) return
    if (availableColumns.some((column) => column.field === selectedField)) return
    onMetric(availableColumns[0]?.field ?? null)
  }, [availableColumns, onMetric, selectedField, selectedRow])
  const selectedColumn = availableColumns.find((column) => column.field === selectedField) ?? availableColumns[0]
  const mountPair = section === "os_mountinfo" && selectedRow !== null
    && Object.hasOwn(selectedRow.values, "free_bytes") && Object.hasOwn(selectedRow.values, "total_bytes")
  const mountPairKind = mountPair && ["available_inodes", "inode_available_percent", "total_inodes"].includes(selectedColumn?.field ?? "") ? "inodes" : "bytes"
  const requestColumn = mountPair ? (mountPairKind === "inodes" ? MOUNT_INODE_PAIR_COLUMN : MOUNT_PAIR_COLUMN) : selectedColumn
  const historyRequest = requestColumn === undefined ? null : selectedRow !== null ? entityHistoryRequest(selectedRow, requestColumn) : selectedKey === null ? null : diskSelectionHistoryRequest(selectedKey, requestColumn)
  const historyKey = historyRequest === null ? null : `${hour}:${historyRequest.key}`
  const requestFields = historyRequest === null ? "[]" : JSON.stringify(historyRequest.fields)
  const requestWhere = historyRequest === null ? "{}" : JSON.stringify(historyRequest.where)
  const requestSection = historyRequest?.section ?? ""
  const requestTypeId = historyRequest?.typeId
  const visibleHistoryKey = historyKey
  const history = useHistoryRequest(visibleHistoryKey, historyRevision,
    visibleHistoryKey === null || requestSection === "" || requestTypeId === undefined ? null : (signal) => {
    const fields = JSON.parse(requestFields) as readonly string[]
    const where = JSON.parse(requestWhere) as Readonly<Record<string, string>>
    return loadSeries(hour, requestSection, where, fields, signal, requestTypeId)
  })
  const namedSelection = selectedRow ?? (section === "os_diskstats" ? history.value?.filter((row) => row.timestamp <= cursor).at(-1) ?? history.value?.[0] ?? null : null)
  const selectionTitle = namedSelection === null ? `${diskSelection?.where.major ?? "—"}:${diskSelection?.where.minor ?? "—"}` : systemEntityInspectorTitle(section, namedSelection, label)
  const chartRows = history.value?.length ? history.value : selectedRow === null ? [] : [selectedRow]
  const chartPoints = useMemo(() => selectedColumn === undefined ? []
    : section === "os_diskstats" ? diskHistoryPoints(chartRows, selectedColumn, diskTimes) : entityMetricPoints(chartRows, selectedColumn), [chartRows, diskTimes, section, selectedColumn])
  const pairSeries = useMemo(() => mountPair ? mountPairSeries(chartRows, t, mountPairKind) : null, [chartRows, mountPair, mountPairKind, t])
  const chartMetadata = selectedRow === null || selectedColumn === undefined || selectedColumn.historyFields !== undefined
    ? null : registryColumn(selectedRow.typeId, physicalField(selectedColumn, selectedRow.typeId))
  return <section className="entity-panel panel min-w-0" data-testid={`system-panel-${section}`}>
    <h2 className="panel-head"><span>{label}</span>{commonPath !== null && <span className="font-mono text-sm font-normal text-fg3" data-testid="system-common-cgroup-path">{commonPath}</span>}</h2>
    <div className="contents">
    <EntityTable
      {...(cgroupTable ? {
        onOrder, onPattern, order: order ?? { column: section.endsWith("cpu") ? "cgroup_used_cores" : section.endsWith("io") ? "rbytes" : section.endsWith("pids") ? "tasks_current" : "current", descending: true }, pattern, searchRequest,
        searchSurface: section as SearchSurface, serverSorted: true,
        onNearEnd: densePageState === "idle" && metadata?.hasMore === true ? onLoadMore : undefined,
        status: <strong>{t("pg.table.shown", { returned: new Intl.NumberFormat(locale).format(rows.length), eligible: new Intl.NumberFormat(locale).format(metadata?.eligible ?? rows.length) })}</strong>,
      } : {})}
      className={section.startsWith("os_cgroup_") ? "cgroup-entity-table" : undefined}
      columns={tableColumns}
      contentSized={!cgroupTable}
      contextLabel={contextLabel}
      empty={t("table.no_rows")}
      requestPhase={requestPhase}
      finding={finding}
      findingField={finding === null ? null : fieldNameForLocator(finding)}
      label={label}
      locale={locale}
      onContextClear={onContextClear}
      {...(metricColumns.length === 0 ? {} : { onSelect: (row: DataRow) => {
        const key = entityRowKey(row)
        onSelectedKey(key)
        if (key !== selectedKey) {
          const first = metricColumns.find((column) => Object.hasOwn(row.values, physicalField(column, row.typeId)))
          onMetric(first?.field ?? null)
        }
      } })}
      rowKey={entityRowKey}
      rowPx={section === "os_cgroup_io" ? 40 : undefined}
      rows={rows}
      selectedKey={selectedKey}
      t={t}
      testId={`system-${section}`}
    />
    {cgroupTable && (densePageState !== "idle" || metadata?.hasMore === true) && <div className="lens-tabs" data-testid="table-paging"><button disabled={densePageState === "loading"} onClick={densePageState === "error" ? onRetry : onLoadMore} type="button">{t(densePageState === "loading" ? "table.loading" : densePageState === "error" ? "table.retry" : "table.load_more")}</button></div>}
    </div>
    {(selectedRow !== null || diskSelection !== null) && (mountPair || selectedColumn !== undefined) && <InspectorPortal identity={`system:${section}:${selectionIdentity}`} onClose={() => { onSelectedKey(null); onMetric(null) }} title={selectionTitle}><aside className="p-[11px]" data-testid={`system-${section}-detail`}>
      {cgroupTable && groupFacts.value?.group !== undefined && groupFacts.value.group !== null && <DetailList>
      <DetailRow term={t("system.field.mount_root.label")} valueRole="machine">{rawText(value(groupFacts.value.group, "mount_root")) ?? "—"}</DetailRow>
      {groupFacts.value.parent !== null && <DetailRow term={t("system.field.parent_path.label")} valueRole="machine"><button className="cursor-pointer border-0 bg-transparent p-0 text-accent" disabled={groupFacts.value.parentResource === null} onClick={() => { const parent = groupFacts.value?.parentResource; if (parent !== null && parent !== undefined) onSelectedKey(entityRowKey(parent)) }} type="button">{rawText(value(groupFacts.value.parent, "cgroup_path"))}</button></DetailRow>}
      {section.endsWith("memory") && <DetailRow term="memory.events">{t(value(groupFacts.value.group, "memory_localevents") === true ? "system.cgroups.events_local" : "system.cgroups.events_recursive")}</DetailRow>}
      {section.endsWith("pids") && <DetailRow term="pids_localevents">{t(value(groupFacts.value.group, "pids_localevents") === true ? "system.cgroups.enabled" : "system.cgroups.disabled")}</DetailRow>}
    </DetailList>}
    {diskMissing || selectedRow === null ? <p role={requestPhase === "error" ? "alert" : "status"}>{t(requestPhase === "pending" ? "history.loading" : requestPhase === "error" ? "history.error" : "system.disk.missing")}</p> : <DetailList>{presentedColumns.filter((column) => (column.available?.(selectedRow) ?? true) && (value(selectedRow, column.field) !== null || column.renderNull !== undefined)).map((column) => {
        const stored = value(selectedRow, column.field)
        const rendered = stored === null && column.renderNull !== undefined ? column.renderNull(selectedRow) : column.render === undefined ? cellAriaValue(stored, column, locale, t) : column.render(selectedRow)
        return <DetailRow key={column.field} term={column.help === undefined ? t(column.label) : <LabelHelp helpKey={column.help} labelKey={column.label} t={t} />} valueRole={detailValueRoleForColumn(column)}>{rendered}</DetailRow>
      })}</DetailList>}
      <InspectorChartPortal identity={`system:${section}:${selectionIdentity}:history`}><section className="system-entity-history min-w-0" data-testid={`system-${section}-history`}>
      <header className="flex items-start px-[7px] pt-1.5">
        {mountPair
          ? <div className="system-history-selector flex max-w-full overflow-x-auto pb-[3px] [scrollbar-width:thin] [&>button+button]:ml-1 [&>button]:min-h-[27px] [&>button]:flex-none [&>button]:cursor-pointer [&>button]:border [&>button]:border-line3 [&>button]:bg-s2 [&>button]:px-[7px] [&>button]:py-1 [&>button]:text-xs [&>button]:text-fg2 [&>button[aria-pressed=true]]:border-accent [&>button[aria-pressed=true]]:bg-accent-soft [&>button[aria-pressed=true]]:text-fg" role="group">
              <button aria-pressed={mountPairKind === "bytes"} onClick={() => onMetric("free_bytes")} type="button">{t("system.field.free_bytes.label")}</button>
              <button aria-pressed={mountPairKind === "inodes"} onClick={() => onMetric("available_inodes")} type="button">{t("system.field.available_inodes.label")}</button>
            </div>
          : <div className="system-history-selector flex max-w-full gap-1 overflow-x-auto pb-[3px] [scrollbar-width:thin] [&>button]:min-h-[27px] [&>button]:flex-none [&>button]:cursor-pointer [&>button]:border [&>button]:border-line3 [&>button]:bg-s2 [&>button]:px-[7px] [&>button]:py-1 [&>button]:text-xs [&>button]:text-fg2 [&>button[aria-pressed=true]]:border-accent [&>button[aria-pressed=true]]:bg-accent-soft [&>button[aria-pressed=true]]:text-fg" role="group">
            {availableColumns.map((column) => <button aria-pressed={column.field === selectedColumn?.field} key={column.field} onClick={() => onMetric(column.field)} type="button">{t(column.label)}</button>)}
          </div>}
      </header>
      {mountPair
        ? pairSeries === null || (pairSeries.length === 0 && history.status === "ready")
          ? <p className="table-empty">{t("status.no_data")}</p>
          : <div className="series-chart"><UPlotChart
              cursor={cursor}
              hour={hour}
              locale={locale}
              onCursor={onCursor}
              reading={(() => { const stored = readingAt(pairSeries?.[0]?.points ?? [], cursor); return stored === null ? "—" : mountPairKind === "bytes" ? humanBytes(stored, locale) : measure(stored, locale) })()}
              series={pairSeries ?? []}
              status={history.status === "ready" ? undefined : <p className={`series-status series-status-${history.status}`} role={history.status === "error" ? "alert" : "status"}>{t(`history.${history.status}`)}</p>}
              t={t}
              testId={`system-${section}-pair`}
            /></div>
        : selectedColumn !== undefined && <SeriesChart
            cursor={cursor}
            durationAxis={selectedColumn.kind === "milliseconds" || selectedColumn.kind === "duration" || selectedColumn.kind === "microseconds"}
            empty={t("history.empty")}
            format={(reading, place) => entityMetricValue(reading, place, selectedColumn, chartMetadata, t)}
            helpKey={selectedColumn.help ?? "chart.metric.help"}
            hour={hour}
            labelKey={selectedColumn.label}
            locale={locale}
            onCursor={onCursor}
            points={chartPoints}
            scale={selectedColumn.kind === "percent" ? "percent" : "nonnegative"}
            status={history.status}
            t={t}
            unit={entityMetricUnit(selectedColumn, locale, chartMetadata, t)}
          />}
      </section></InspectorChartPortal>
    </aside></InspectorPortal>}
  </section>
}
