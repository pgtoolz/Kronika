import { useEffect, useMemo, useRef, useState } from "react"
import { fieldNameForLocator, loadSeries, resolveLocator, type DataRow, type Finding, type HourData, type SnapshotRows } from "./api"
import { contextualRows, type EntityContext } from "./entity-context"
import type { TableOrder } from "./entity-table"
import type { Translate } from "./help"
import { useHistoryRequest } from "./history-request"
import { asNumber, humanBytes, rawText, snapshot, value, type Locale } from "./model"
import type { SearchRequestState } from "./search-request"
import { SeriesChart, type ChartPoint } from "./series-chart"
import {
  BREAKDOWN_COLORS,
  CGROUP_TABLE_COLUMNS,
  cgroupTableSection,
  CONTAINER_KEYS,
  LEDGER_DEFAULT_MODE,
  LEDGER_MODES,
  LEDGER_SECTION,
  metricChartUnit,
  metricLane,
  metricResource,
  NO_TIMES,
  RESOURCE_GROUP,
  RESOURCE_LANE,
  resourceSelection,
  sectionEntities,
  SYSTEM_ENTITIES,
  SYSTEM_METRICS,
  type HostMode,
  type MetricSpec,
} from "./system-catalog"
import { SystemEntityPanel } from "./system-panel"
import { distinctTimes, hostDiskFacts, hostDiskSnapshot, systemEntityRows } from "./system-rows"
import { cgroupSelectionRequest, entityKeyOwnedBySection } from "./system-selection"
import {
  currentPointValue,
  dockGroupMetrics,
  fallbackMetric,
  laneChartPoints,
  metricChartValue,
  metricHistoryPoints,
  metricHistoryRequest,
  metricPoints,
  metricRequestKey,
  metricTabLabel,
  resourceBreakdownSeries,
} from "./system-series"
import { SPARK_GROUPS, SparkTile } from "./system-sparks"
import { CpuTopologyReference, StorageTopologyReference } from "./system-topology"
import { secondMetricLane, sectionRows, storedNumber, uniqueStrings } from "./system-values"
import { TableRequestPlaceholder, type TableRequestPhase } from "./table-request"
import { Tile } from "./tile"
import { UPlotChart } from "./uplot-chart"
import { isContainerResource, UseTable, type LedgerKey, type UseResourceKey } from "./use-table"
export {
  metricChartUnit,
  type MetricHistoryRequest,
  type EntityHistoryRequest,
  SYSTEM_METRICS,
  type SystemGroup,
  hostTimelineLane,
  SYSTEM_ENTITIES,
  CGROUP_TABLE_SECTIONS,
  cgroupTableSection,
  cgroupTableRequest,
  CGROUP_TABLE_COLUMNS,
  SYSTEM_REQUESTS,
  recordedEnvironment,
} from "./system-catalog"
export { sparkStats, SparkTile } from "./system-sparks"
export { type StorageTopologyMount, storageTopologyEntries, mountPairSeries } from "./system-topology"
export {
  chartableEntityColumns,
  loadSelectedCgroupRow,
  cgroupSelectionRequest,
  diskSelectionHistoryRequest,
  entitySelectionMatches,
  entityHistoryRequest,
  sharedCgroupPath,
  entityKeyOwnedBySection,
  entityMetricUnit,
  entityMetricValue,
} from "./system-selection"
export {
  entityRowKey,
  systemEntityRows,
  hostDiskFacts,
  diskHistoryPoints,
  cgroupDevicePresentations,
  type CgroupLowerLayer,
  localizedSystemColumns,
  effectiveCpuCapacity,
} from "./system-rows"
export { INVENTORY_METRIC_IDS } from "./system-values"
export {
  metricPoints,
  dockGroupMetrics,
  resourceBreakdownSeries,
  metricHistoryRequest,
  systemNavigationSections,
  metricRequestKey,
  metricHistoryPoints,
  hasMetric,
  currentValue,
  metricValue,
  metricChartValue,
  fallbackMetric,
} from "./system-series"

export function SystemView({
  context,
  contextRow,
  densePageState,
  metadata,
  segmentId,
  onLoadMore,
  onRetry,
  onOrder,
  onPattern,
  order,
  pattern,
  searchRequest,
  cursor,
  data,
  environment,
  focus,
  historyRevision,
  hour,
  locale,
  metric,
  onCursor,
  onContextClear,
  onMetric,
  onSelectedKey,
  selectedKey,
  requestPhase = "ready",
  t,
}: {
  readonly context: EntityContext | null
  readonly contextRow: DataRow | null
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
  readonly cursor: number
  readonly data: HourData
  readonly environment: "machine" | "container" | null
  readonly focus: Finding | null
  readonly historyRevision: number
  readonly hour: number
  readonly locale: Locale
  readonly metric: string | null
  readonly onCursor: (timestamp: number) => void
  readonly onContextClear: () => void
  readonly onMetric: (metric: string | null) => void
  readonly onSelectedKey: (key: string | null) => void
  readonly selectedKey: string | null
  readonly requestPhase?: TableRequestPhase | undefined
  readonly t: Translate
}) {
  const diskBusyTimes = useMemo(() => data.lanePoints.filter((point) => point.lane === "disk_busy").map((point) => point.timestamp), [data.lanePoints])
  const available = useMemo(() => SYSTEM_METRICS.map((spec) => ({ points: metricPoints(data, spec), spec }))
    .filter(({ points, spec }) => points.some((point) => point.value !== null && Number.isFinite(point.value))
      || (spec.id === "cpu_actual_frequency" && sectionRows(data, "os_cpufreq").some((row) => {
        const frequency = storedNumber(row, "actual_frequency_hz")
        return frequency !== undefined && frequency !== null && Number.isFinite(frequency)
      }))), [data])
  const selectedDisk = selectedKey !== null && cgroupSelectionRequest(selectedKey, "os_diskstats") !== null
  const activeCgroup = cgroupTableSection(metric, data.availableSections)
  const cgroupMetric = metric?.split(".")[1] ?? null
  const selectedSpec = metric === null ? undefined : SYSTEM_METRICS.find((spec) => spec.id === metric)
  // The address owns the chosen metric and opens its ledger row.
  const [expanded, setExpanded] = useState<ReadonlySet<LedgerKey>>(() => {
    const key = activeCgroup === null ? (selectedSpec === undefined ? null : metricResource(selectedSpec)) : activeCgroup.replace(/^os_cgroup(?:_v2)?_/, "cgroup_") as LedgerKey
    return new Set<LedgerKey>(selectedDisk ? ["disk"] : key === null ? [] : [key])
  })
  const openRow = (key: LedgerKey) => { if (isContainerResource(key)) onMetric(key); setExpanded((current) => current.has(key) ? current : new Set([...current, key])) }
  const [groupMetric, setGroupMetric] = useState<Readonly<Record<string, string>>>({})
  const [groupMode, setGroupMode] = useState<Readonly<Record<string, HostMode | null>>>({})
  useEffect(() => {
    if (!selectedDisk) return
    setExpanded((current) => current.has("disk") ? current : new Set([...current, "disk"]))
    setGroupMode((current) => current.disk === "io" ? current : { ...current, disk: "io" })
  }, [selectedDisk, selectedKey])
  const toggleRow = (key: LedgerKey) => {
    if (isContainerResource(key)) onMetric(expanded.has(key) ? null : key)
    setExpanded((current) => {
    const next = new Set(current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
    })
  }
  const chooseMetric = (key: LedgerKey, id: string) => {
    setExpanded((current) => current.has(key) ? current : new Set([...current, key]))
    setGroupMetric((current) => ({ ...current, [key]: id }))
    onSelectedKey(null)
    onMetric(isContainerResource(key) ? `${key}.${id}` : id)
  }
  useEffect(() => {
    if (selectedSpec === undefined) return
    const key = metricResource(selectedSpec)
    if (key === null) return
    setExpanded((current) => current.has(key) ? current : new Set([...current, key]))
    setGroupMetric((current) => current[key] === selectedSpec.id ? current : { ...current, [key]: selectedSpec.id })
  }, [selectedSpec])
  useEffect(() => {
    if (activeCgroup === null) return
    const key = activeCgroup.replace(/^os_cgroup(?:_v2)?_/, "cgroup_") as LedgerKey
    setExpanded((current) => new Set([...current].filter((item) => !isContainerResource(item)).concat(key)))
  }, [activeCgroup])
  const appliedFocus = useRef<Finding | null>(null)
  useEffect(() => {
    if (focus === null) {
      appliedFocus.current = null
      return
    }
    if (focus === appliedFocus.current) return
    const field = fieldNameForLocator(focus)
    const focusedRow = resolveLocator(data, focus)?.row ?? null
    const resource = asNumber(value(focusedRow, "resource"))
    const fallback = fallbackMetric(focus.logicalName)
    const match = available.find(({ spec }) => spec.section === focus.logicalName && spec.field === field
      && (spec.resource === undefined || spec.resource === resource))
      ?? (fallback === null ? undefined : available.find(({ spec }) => spec.id === fallback))
    if (match !== undefined) {
      appliedFocus.current = focus
      const key = metricResource(match.spec)
      if (key !== null) {
        setExpanded((current) => current.has(key) ? current : new Set([...current, key]))
        setGroupMetric((current) => ({ ...current, [key]: match.spec.id }))
      }
      onMetric(match.spec.id)
    }
  }, [available, data, focus, onMetric])
  const withContent = useMemo(() => new Set<UseResourceKey>([
    ...(Object.keys(RESOURCE_GROUP) as UseResourceKey[]).filter((key) =>
      available.some(({ spec }) => spec.group === RESOURCE_GROUP[key])
        || sectionEntities(LEDGER_SECTION[key], LEDGER_DEFAULT_MODE[key] ?? null).some((name) => data.availableSections.includes(name))),
    ...CONTAINER_KEYS.filter((key) => data.availableSections.includes(LEDGER_SECTION[key]) || data.availableSections.includes(LEDGER_SECTION[key].replace("os_cgroup_", "os_cgroup_v2_"))),
  ]), [available, data.availableSections, environment])
  const chartMetricFor = (key: LedgerKey): string | null => {
    if (isContainerResource(key)) return null
    return groupMetric[key] ?? resourceSelection(available, key)
  }
  const renderExpansion = (key: LedgerKey) => {
    const legacy = LEDGER_SECTION[key]
    const current = legacy.replace("os_cgroup_", "os_cgroup_v2_")
    const sectionName = isContainerResource(key) && data.availableSections.includes(current) ? current : legacy
    const modes = LEDGER_MODES[key] ?? []
    const mode = groupMode[key] === undefined ? LEDGER_DEFAULT_MODE[key] ?? null : groupMode[key]!
    const entities = isContainerResource(key) ? [sectionName] : sectionEntities(sectionName, mode)
    const chartMetric = chartMetricFor(key)
    return <div className="grid min-w-0 gap-2 px-2 pb-2 pt-2">


      {chartMetric !== null && <SystemGroupChart available={available} cursor={cursor} data={data} groupKey={key} historyRevision={historyRevision} hour={hour} locale={locale} metricId={chartMetric} onCursor={onCursor} onSelect={(id) => chooseMetric(key, id)} t={t} />}
      {modes.length > 0 && <div aria-label={t(`section.${sectionName}`)} className="dock-tabs" data-testid={`host-${sectionName}-modes`} role="group">
        {modes.map((choice) => <button aria-pressed={mode === choice} key={choice} onClick={() => setGroupMode((current) => ({ ...current, [key]: key === "cpu" && current[key] === choice ? null : choice }))} type="button">{t(`host.mode.${choice}`)}</button>)}
      </div>}
      {sectionName === "cpu" && mode === "topology" && <CpuTopologyReference locale={locale} policies={systemEntityRows(data, "os_cpufreq_policy", cursor)} requestPhase={requestPhase} rows={systemEntityRows(data, "os_topology", cursor)} t={t} />}
      {sectionName === "storage" && mode === "topology" && <StorageTopologyReference
        devices={systemEntityRows(data, "os_diskstats", cursor)}
        edges={systemEntityRows(data, "os_block_topology", cursor)}
        mounts={systemEntityRows(data, "os_mountinfo", cursor)}
        requestPhase={requestPhase}
        t={t}
      />}
      {entities.length > 0 && <section className="entity-panels grid grid-cols-1 content-start gap-2">
        {[...SYSTEM_ENTITIES, ...Object.entries(CGROUP_TABLE_COLUMNS).flatMap(([section, columns]) => [section, section.replace("_v2_", "_")].map((name) => ({ section: name, columns, label: `system.entities.cgroup_${name.endsWith("pids") ? "tasks" : name.split("_").at(-1)}` })))].filter((entity) => entities.includes(entity.section)).map((entity) => {
          const snapshotRows = systemEntityRows(data, entity.section, cursor)
          const diskFacts = entity.section === "os_diskstats" ? hostDiskSnapshot(data, cursor) : null
          const allRows = diskFacts === null ? snapshotRows : snapshotRows.map((row) => hostDiskFacts(row, diskFacts, t))
          const activeContext = context?.logicalName === entity.section ? context : null
          const rows = contextualRows(allRows, activeContext, activeContext === null ? null : contextRow)
          if (rows.length === 0 && activeContext === null && requestPhase === "ready" && !isContainerResource(key) && !(entity.section === "os_diskstats" && selectedKey !== null && entityKeyOwnedBySection(selectedKey, entity.section))) return null
          if (rows.length === 0 && activeContext === null && !data.availableSections.includes(entity.section) && !data.availableSections.includes(entity.section.replace("_v2_", "_"))) return null
          const finding = focus?.logicalName === entity.section ? focus : null
          return <SystemEntityPanel
            columns={entity.columns}
            diskTimes={entity.section === "os_diskstats" ? diskBusyTimes : NO_TIMES}
            {...(isContainerResource(key) ? { metadata, segmentId, densePageState, onLoadMore, onRetry, onOrder, onPattern, order, pattern, searchRequest } : {})}
            contextLabel={activeContext?.label}
            cursor={cursor}
            finding={finding}
            historyRevision={historyRevision}
            hour={hour}
            key={entity.section}
            label={t(entity.label)}
            locale={locale}
            onContextClear={activeContext === null ? undefined : onContextClear}
            onCursor={onCursor}
            onMetric={isContainerResource(key) ? (field) => onMetric(field === null ? key : `${key}.${field}`) : onMetric}
            onSelectedKey={onSelectedKey}
            rows={rows}
            section={entity.section}
            selectedField={isContainerResource(key) ? cgroupMetric : metric}
            selectedKey={selectedKey}
            requestPhase={requestPhase}
            t={t}
          />
        })}
      </section>}
    </div>
  }
  return <>
    <div className="spark-grid" data-testid="spark-grid">
      {SPARK_GROUPS.map(([group, resource]) => <SparkTile available={available} cursor={cursor} data={data} group={group} historyRevision={historyRevision} hour={hour} key={group} locale={locale} onSelect={(id) => onMetric(id)} resource={resource} t={t} />)}
    </div>
    <Tile className="system-main mt-0 min-w-0" kind="data" t={t} title={t("use.title")}>
      <UseTable
        cgroupPaths={uniqueStrings(snapshot(sectionRows(data, "os_cgroup_context"), cursor).flatMap((row) => ["cpu_path", "memory_path", "io_path", "pids_path"].flatMap((field) => { const path = rawText(value(row, field)); return path === null ? [] : [path] }))).join(" · ")}
        containerScopes={environment === "container"}
        cursor={cursor}
        expanded={expanded}
        hour={hour}
        lanePoints={data.lanePoints}
        locale={locale}
        metric={metric}
        onCellSelect={chooseMetric}
        onOpenRow={openRow}
        onToggle={toggleRow}
        renderExpansion={renderExpansion}
        t={t}
        withContent={withContent}
      />
      {available.length === 0 && (requestPhase !== "ready" || withContent.size === 0) && <TableRequestPlaceholder empty={t("system.no_metrics")} phase={requestPhase} t={t} testId="system-request-state" />}
    </Tile>
  </>
}

function SystemGroupChart({
  available,
  cursor,
  data,
  groupKey,
  historyRevision,
  hour,
  locale,
  metricId,
  onCursor,
  onSelect,
  t,
}: {
  readonly available: readonly { readonly points: readonly ChartPoint[]; readonly spec: MetricSpec }[]
  readonly cursor: number
  readonly data: HourData
  readonly groupKey: LedgerKey
  readonly historyRevision: number
  readonly hour: number
  readonly locale: Locale
  readonly metricId: string
  readonly onCursor: (timestamp: number) => void
  readonly onSelect: (id: string) => void
  readonly t: Translate
}) {
  const selectedSpec = SYSTEM_METRICS.find((spec) => spec.id === metricId) ?? SYSTEM_METRICS[0]!
  const selectedMetric = {
    points: available.find(({ spec }) => spec.id === selectedSpec.id)?.points ?? [],
    spec: selectedSpec,
  }
  const meta = useMemo(() => {
    const group = selectedMetric.spec.group
    const lane = (Object.keys(RESOURCE_GROUP) as UseResourceKey[]).find((key) => RESOURCE_GROUP[key] === group)
    return dockGroupMetrics(available.filter(({ spec }) => spec.group === group).map(({ spec }) => spec), lane === undefined ? undefined : RESOURCE_LANE[lane])
  }, [available, selectedMetric.spec.group])
  const fallbackPoints = selectedMetric.points
  const request = useMemo(() => metricHistoryRequest(selectedMetric.spec), [selectedMetric.spec])
  const requestKey = request === null ? null : metricRequestKey(hour, selectedMetric.spec, request)
  // CPU-share components require per-CPU history.
  const needsHistory = request !== null && requestKey !== null
    && (distinctTimes(fallbackPoints) <= 1 || selectedMetric.spec.id === "cpu_busy")
  const loadedHistory = useHistoryRequest(needsHistory ? requestKey : null, historyRevision,
    !needsHistory || request === null ? null : (signal) => loadSeries(hour, request.section, request.where, request.fields, signal))
  const selectedPoints = useMemo(() => {
    if (loadedHistory.value === null) return fallbackPoints
    const loadedPoints = metricHistoryPoints(selectedMetric.spec, loadedHistory.value)
    return loadedPoints.length === 0 ? fallbackPoints : loadedPoints
  }, [fallbackPoints, loadedHistory.value, selectedMetric.spec])
  const historyRows = loadedHistory.value !== null && loadedHistory.value.length !== 0
    ? loadedHistory.value
    : request === null ? [] : sectionRows(data, request.section)
  const historyUsesRates = loadedHistory.value === null
    && request !== null
    && (data.rateColumns?.[request.section] ?? []).length !== 0
  const componentSeries = useMemo(() => resourceBreakdownSeries(
    selectedMetric.spec.id,
    historyRows,
    historyUsesRates,
    locale,
    t,
  ), [historyRows, historyUsesRates, locale, selectedMetric.spec.id, t])
  const breakdown = useMemo(() => {
    if (selectedMetric.spec.id !== "cpu_busy" || componentSeries.length === 0) return componentSeries
    const spec = selectedMetric.spec
    const format = (reading: number, place: Locale) => metricChartValue(reading, place, spec.unit)
    return [{
      color: BREAKDOWN_COLORS[0]!,
      helpKey: spec.help,
      id: spec.id,
      label: t(spec.label),
      labelKey: spec.label,
      points: selectedPoints,
      scale: "percent" as const,
      tick: format,
      unit: metricChartUnit(spec, locale),
      value: format,
    }, ...componentSeries]
  }, [componentSeries, locale, selectedMetric.spec, selectedPoints, t])
  const secondLane = secondMetricLane(selectedMetric.spec)
  const secondPoints = useMemo(() => {
    if (secondLane === null) return undefined
    if (loadedHistory.value !== null) {
      const secondSpec = SYSTEM_METRICS.find((spec) => spec.id === "network_tx")
      const loaded = secondSpec === undefined ? [] : metricHistoryPoints(secondSpec, loadedHistory.value)
      if (loaded.length !== 0) return loaded
    }
    return laneChartPoints(data, secondLane)
  }, [data, loadedHistory.value, secondLane])
  if (SYSTEM_METRICS.every((spec) => spec.id !== metricId)) return null
  return <div className="grid min-w-0 gap-[7px] use-expansion__chart" data-testid={`system-group-chart-${groupKey}`}>
    <div aria-label={t(`section.${selectedMetric.spec.group}`)} className="lens-tabs max-w-full flex-wrap" role="group">
      {meta.chips.map((spec) => <button aria-pressed={spec.id === meta.chartChip(metricId)} data-testid={`system-metric-${spec.id}`} key={spec.id} onClick={() => onSelect(spec.id)} type="button">{t(metricTabLabel(spec))}</button>)}
    </div>
    {breakdown.length === 0
      ? <SeriesChart cursor={cursor} empty={t("history.empty")} format={(reading, place) => metricChartValue(reading, place, selectedMetric.spec.unit)} helpKey={selectedMetric.spec.help} hour={hour} labelKey={selectedMetric.spec.label} locale={locale} onCursor={onCursor} points={selectedPoints} scale={selectedMetric.spec.unit === "%" && metricLane(selectedMetric.spec) !== "disk_busy" ? "percent" : "nonnegative"} second={secondPoints} secondHelpKey={secondLane === null ? undefined : "system.metric.network_tx.help"} secondLabelKey={secondLane === null ? undefined : "system.metric.network_tx.label"} stats status={needsHistory ? loadedHistory.status : "ready"} t={t} tickFormat={selectedMetric.spec.unit === " B" ? (reading, place) => humanBytes(reading, place, "/s") : undefined} unit={metricChartUnit(selectedMetric.spec, locale)} />
      : <div className="series-chart"><UPlotChart cursor={cursor} hour={hour} isolate={{ anchor: selectedMetric.spec.id }} locale={locale} onCursor={onCursor} reading={currentPointValue(selectedPoints, cursor, locale, selectedMetric.spec.unit)} series={breakdown} stats status={!needsHistory || loadedHistory.status === "ready" ? undefined : <p className={`series-status series-status-${loadedHistory.status}`} role={loadedHistory.status === "error" ? "alert" : "status"}>{t(`history.${loadedHistory.status}`)}</p>} t={t} testId={`system-${selectedMetric.spec.group}-composition`} /></div>}
  </div>
}
