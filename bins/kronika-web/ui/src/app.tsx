import { Activity, ChartLine, CircleHelp, Download, LogOut, Moon, Plug, RotateCw, Sun } from "lucide-react"
import { translation } from "kronika:i18n"
import { ProcessesActivity } from "./activity"
import { historyAddress } from "./build-mode"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { createRoot } from "react-dom/client"

import {
  TIMELINE_REQUESTS,
  acceptResponse,
  loadTimeline,
  loadTimelineLanes,
  loadSeries,
  hourOf,
  loadSnapshot,
  loadSnapshotGroups,
  loadSnapshotNeighbor,
  mergeSnapshotData,
  snapshotRequestGroups,
  fieldNameForLocator,
  viewData,
  withTimelineLanes,
  resolveLocator,
  PRODUCT_SECTION_GROUPS,
  POSTGRESQL_CONTEXT_REQUESTS,
  type DataRow,
  type SectionRequest,
  type SegmentBound,
  type Finding,
  type HourData,
  type SnapshotOptions,
  type SnapshotDirection,
  type StatementScope,
  type SnapshotRequestGroup,
  type TimelineData,
  recordedEnvironmentFromContexts,
} from "./api"
import type { TableOrder } from "./entity-table"
import type { ChartVariant, EventsVariant, MapOverride, TableOverride, TilesVariant, ViewOverrides } from "./adaptive"
import { pgSectionOf, readAddress, sourceOf, stepOf, viewOf, withoutViewReset, writeAddress, type InspectorPanel, type PgLens, type Source } from "./address"
import { ActivityFacts } from "./detail-activity"
import { DetailDock, PROCESS_HISTORY_FIELDS } from "./detail"
import { loadDisplayTimeZone, saveDisplayTimeZone, type DisplayTimeZone } from "./display-time"
import { DisplayTimeProvider, DisplayTimeScope, useDisplayTime } from "./display-time-context"
import { contextualRows, entityContext, findingRoute, type EntityContext } from "./entity-context"
import { mergeObservationTimestamps, observationTimestamps } from "./cursor-timestamps"
import { CursorNavigationContext, snapshotNavigationSections } from "./cursor-navigation"
import { EventsView } from "./events-view"
import { ExportProvider } from "./export-context"
import { hourRange, rangeOnHour, type ExportRange } from "./export-range"
import { ExportDialog } from "./export-dialog"
import { isDeadlockSignal } from "./deadlock"
import { findingProjection } from "./finding-presentation"
import { trackOpeners } from "./focus"
import { HelpPanel, type Translate, versionLabel } from "./help"
import { McpPanel } from "./mcp-connect"
import { MobileControls } from "./mobile-controls"
import { useHistoryRequest } from "./history-request"
import { HourSkeleton, type LoadProgress } from "./hour-skeleton"
import { HourPicker } from "./hour-picker"
import { Inspector, InspectorPortalProvider, InspectorRelatedPortal } from "./inspector"
import { keyboardTargetOwnsArrows, overlayShortcut } from "./keyboard"
import { rowMatchesLocator } from "./locator"
import { Login } from "./login"
import { parseSearch, type SearchSurface } from "./search"
import { findAfterSurfaceNavigation, searchSurfaceForLocation, searchSurfaceForSection } from "./search-navigation"
import { beginSearchRequest, IDLE_SEARCH_REQUEST, searchRequestForSurface, type SearchRequestState } from "./search-request"
import { SectionBar } from "./section-bar"
import {
  asNumber,
  floorHour,
  interpolate,
  processKey,
  processLens,
  rawText,
  snapshot,
  value,
  type Lens,
  type Locale,
} from "./model"
import { PostgresView, postgresTimelineLane, statementScopeFor, type PostgresSection } from "./postgres-view"
import { planRequest, statementRequest, type PlanLens, type StatementLens } from "./postgres-metrics"
import { isRelationLens, relationRequest, type RelationGroup, type RelationLens, type RelationNavigation, type RelationSection } from "./postgres-relations"
import { EMPTY_PROCESS_SUMMARY, LENS_FIELDS, ProcessSummary, ProcessTable, processSummaryReducer, processTableDefaultOrder } from "./process-table"
import { buildProcessForest } from "./process-tree"
import { latestTimelineTimestamp, refreshedCursor, refreshIsInactive, scheduleRefresh } from "./refresh"
import { reportLatestHour, reportVisibleAt, reportVisibleCursor, reportVisibleRange } from "./report-transport"
import type { ChartPoint } from "./series-chart"
import { apiFetch, bootstrapSession, getSessionSnapshot, logout, subscribeSession } from "./session"
import { activityForProcess, hasPostgresTelemetry, postgresProcessesShared, recordedLinuxEnabled } from "./source-availability"
import { persistentStorage } from "./storage"
import type { RelatedNavigation } from "./statement-navigation"
import {
  cgroupTableRequest,
  cgroupTableSection,
  SYSTEM_REQUESTS,
  systemNavigationSections,
  SystemView, hostTimelineLane,
  recordedEnvironment,
} from "./system-view"
import { beginSnapshotRequest, READY_SNAPSHOT_REQUEST, settleSnapshotRequest, snapshotRowsVisible, tableRequestPhase, visibleSnapshotRequest, type SnapshotRequestState } from "./table-request"
import { Timeline, TimelineActionsContext, TimelineRequestContext, type TimelineRequestPhase } from "./timeline"
import { TimezoneSelect } from "./timezone-select"
import { installReportSupport } from "./report-support"
import { installViewportCss } from "./viewport"

type Theme = "dark" | "light"

const EMPTY_DATA: HourData = {
  sections: {}, rateColumns: {}, snapshotRows: [], availableSections: [], syntheticDemo: false, postgresqlConfigured: false, postgresqlPresent: false, processes: [], activities: [], load: [], memory: [], pressure: [], health: [],
  points: [], lanePoints: [], laneContexts: [], findings: [], findingGroups: [],
}

interface CurrentSnapshot {
  readonly companionPending: boolean
  readonly cursor: number | null
  readonly data: HourData
  readonly denseSection: string | null
  readonly owner: string | null
  readonly target: string | null
}

const EMPTY_CURRENT_SNAPSHOT: CurrentSnapshot = { companionPending: false, cursor: null, data: EMPTY_DATA, denseSection: null, owner: null, target: null }

const VIEW_REQUESTS: Readonly<Record<string, readonly SectionRequest[]>> = {
  host: [...TIMELINE_REQUESTS, ...SYSTEM_REQUESTS],
  "postgresql:overview": [...TIMELINE_REQUESTS, ...POSTGRESQL_CONTEXT_REQUESTS, { section: "pg_stat_activity", fields: ["datname", "application_name"] }],
  "postgresql:activity": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlActivity.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  "postgresql:vacuum": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlVacuum.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  "postgresql:locks": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlLocks.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  "postgresql:databases": [...TIMELINE_REQUESTS, ...PRODUCT_SECTION_GROUPS.postgresqlDatabases.map(section), ...POSTGRESQL_CONTEXT_REQUESTS],
  events: TIMELINE_REQUESTS,
}

function processRequest(lens: Lens): SectionRequest {
  // Omit pageSize to request the complete snapshot for the tree.
  if (lens === "tree") return { section: "os_process" }
  const selected = processTableDefaultOrder(lens).column
  return {
    section: "os_process",
    pageSize: 200,
    defaultOrder: [selected],
    fallbackOrder: ["pid"],
    order: Object.fromEntries(LENS_FIELDS[lens].map((field) => [field.id, field.id === "command" ? ["cmdline", "comm"] : [field.field ?? field.id]])),
  }
}

function section(name: string): SectionRequest { return { section: name } }

const HELP_SYSTEM = [
  { label: "system.metric.health.label", help: "lane.health.os_health.help" },
  { label: "system.metric.cpu_used_cores.label", help: "system.metric.cpu_used_cores.help" },
  { label: "system.metric.cpu_capacity.label", help: "system.metric.cpu_capacity.help" },
  { label: "system.metric.cpu_actual_frequency.label", help: "system.metric.cpu_actual_frequency.help" },
  { label: "system.metric.cpu_scaling_frequency.label", help: "system.metric.cpu_scaling_frequency.help" },
  { label: "system.metric.cpu_user.label", help: "system.metric.cpu_user.help" },
  { label: "system.metric.cpu_system.label", help: "system.metric.cpu_system.help" },
  { label: "system.metric.cpu_iowait.label", help: "system.metric.cpu_iowait.help" },
  { label: "system.metric.cpu_steal.label", help: "system.metric.cpu_steal.help" },
  { label: "system.metric.load1.label", help: "system.metric.load1.help" },
  { label: "system.metric.mem_available.label", help: "system.metric.mem_available.help" },
  { label: "system.metric.mem_anon.label", help: "system.metric.mem_anon.help" },
  { label: "system.metric.mem_file_cache.label", help: "system.metric.mem_file_cache.help" },
  { label: "system.metric.mem_s_reclaimable.label", help: "system.metric.mem_s_reclaimable.help" },
  { label: "system.metric.mem_s_unreclaim.label", help: "system.metric.mem_s_unreclaim.help" },
  { label: "system.metric.cpu_pressure.label", help: "system.metric.cpu_pressure.help" },
  { label: "system.metric.memory_pressure.label", help: "system.metric.memory_pressure.help" },
  { label: "system.metric.io_pressure.label", help: "system.metric.io_pressure.help" },
  { label: "system.metric.filesystem_free_min.label", help: "system.metric.filesystem_free_min.help" },
] as const

const HELP_PROCESS = [
  { label: "col.pid.label", help: "col.pid.help" },
  { label: "col.command.label", help: "col.command.help" },
  { label: "detail.pg.title", help: "detail.pg.help" },
  { label: "pg.query.label", help: "pg.query.help" },
] as const

const HELP_POSTGRESQL = [
  { label: "pg.pid.label", help: "pg.pid.help" },
  { label: "pg.backend_type.label", help: "pg.backend_type.help" },
  { label: "pg.state.label", help: "pg.state.help" },
  { label: "pg.wait_event.label", help: "pg.wait_event.help" },
  { label: "pg.query.label", help: "pg.query.help" },
] as const

const HELP_EVENTS = [
  { label: "locator.event", help: "locator.event.help" },
  { label: "locator.known_bad", help: "locator.known_bad.help" },
] as const

function Kronika() {
  const [locale, setLocale] = useState<Locale>(initialLocale)
  const [displayZone, setDisplayZone] = useState<DisplayTimeZone>(() => loadDisplayTimeZone(persistentStorage))
  const t = useMemo<Translate>(() => (key, slots = {}) => {
    const template = translation(locale, key) ?? key
    return interpolate(template, slots)
  }, [locale])
  useEffect(() => {
    document.documentElement.lang = locale
    try { persistentStorage.setItem("kronika.locale", locale) } catch {}
  }, [locale])
  useEffect(() => saveDisplayTimeZone(persistentStorage, displayZone), [displayZone])
  const application = <DisplayTimeProvider locale={locale} mode={displayZone} setMode={setDisplayZone}><App locale={locale} onLocale={setLocale} t={t} /></DisplayTimeProvider>
  return KRONIKA_REPORT
    ? application
    : <NativeSession locale={locale} onLocale={setLocale} t={t}>{application}</NativeSession>
}

function NativeSession({ children, locale, onLocale, t }: {
  readonly children: ReactNode
  readonly locale: Locale
  readonly onLocale: (locale: Locale) => void
  readonly t: Translate
}) {
  const session = useSyncExternalStore(subscribeSession, getSessionSnapshot, getSessionSnapshot)
  if (session === "pending") return null
  return session === "signed-in"
    ? children
    : <Login expired={session === "expired"} locale={locale} onLocale={onLocale} t={t} />
}

function App({ locale, onLocale, t }: {
  readonly locale: Locale
  readonly onLocale: (locale: Locale) => void
  readonly t: Translate
}) {
  const time = useDisplayTime()
  const opened = useRef(readAddress(window.location.search))
  const [viewOverrides, setViewOverrides] = useState<ViewOverrides>(() => withoutViewReset(readAddress(window.location.search).viewOverrides))
  const setViewOverride = useCallback((kind: Exclude<keyof ViewOverrides, "reset">, value: string | undefined) => {
    setViewOverrides((current) => {
      const next: ViewOverrides = { ...current }
      delete next.reset
      if (value === undefined) delete next[kind]
      else if (kind === "table") next.table = value as TableOverride
      else if (kind === "events") next.events = value as EventsVariant
      else if (kind === "chart") next.chart = value as ChartVariant
      else if (kind === "tiles") next.tiles = value as TilesVariant
      else next.map = value as MapOverride
      return next
    })
  }, [])
  const [reportRange] = useState(() => KRONIKA_REPORT ? reportVisibleRange() : null)
  const initialAt = reportVisibleAt(opened.current.at, reportRange)
  const replaceReportAddress = useRef(true)
  const [cursor, setCursor] = useState(0)
  const neighborRequest = useRef<AbortController | null>(null)
  const [neighborPending, setNeighborPending] = useState(false)
  const [neighborMissing, setNeighborMissing] = useState<SnapshotDirection | null>(null)
  const cursorClock = useRef<HTMLSpanElement>(null)
  const cursorClockPreview = useRef<number | null>(null)
  const cursorClockValue = useRef({ cursor, time })
  cursorClockValue.current = { cursor, time }
  const previewClock = useCallback((timestamp: number | null) => {
    cursorClockPreview.current = timestamp
    const node = cursorClock.current
    if (node === null) return
    const current = cursorClockValue.current
    const shown = timestamp ?? current.cursor
    node.textContent = shown === 0 ? "—" : current.time.clock(shown)
  }, [])
  const [database, setDatabase] = useState<string | null>(null)
  const instanceLabelRequest = useRef<AbortController | null>(null)
  useEffect(() => () => instanceLabelRequest.current?.abort(), [])
  useEffect(() => {
    document.title = database === null ? "Kronika" : `${database} — Kronika`
    return () => {
      document.title = "Kronika"
    }
  }, [database])
  const [theme, setTheme] = useState<Theme>(initialTheme)
  const [hour, setHour] = useState<number | null>(initialAt === null ? null : floorHour(initialAt))
  const wanted = useRef(initialAt)
  const [availableHours, setAvailableHours] = useState<readonly number[]>([])
  useEffect(() => previewClock(cursorClockPreview.current), [cursor, previewClock, time])
  const followsLatest = useRef(initialAt === null)
  const [timelineData, setTimelineData] = useState<HourData>(EMPTY_DATA)
  const [backgroundTimeline, setBackgroundTimeline] = useState<TimelineData | null>(null)
  const [settledLanes, setSettledLanes] = useState<{ timeline: TimelineData; phase: "ready" | "error" } | null>(null)
  const [serverVersion, setServerVersion] = useState<string | null>(null)
  const [serverBuild, setServerBuild] = useState<string | null>(null)
  const backgroundTimelineRef = useRef(backgroundTimeline)
  backgroundTimelineRef.current = backgroundTimeline
  const [backgroundReadyHour, setBackgroundReadyHour] = useState<number | null>(null)
  const [snapshotReloadVersion, setSnapshotReloadVersion] = useState(0)
  const [processReadyHour, setProcessReadyHour] = useState<number | null>(null)
  const foregroundReadyKey = useRef<string | null>(null)
  const [currentSnapshot, setCurrentSnapshot] = useState<CurrentSnapshot>(EMPTY_CURRENT_SNAPSHOT)
  const pgPresent = hasPostgresTelemetry(timelineData)
  const [loading, setLoading] = useState(true)
  const [loadProgress, setLoadProgress] = useState<LoadProgress | undefined>(undefined)
  const loadThrottle = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState<Source>(sourceOf(opened.current.view))
  const [systemMetric, setSystemMetric] = useState<string | null>(opened.current.metric)
  const osEnabled = recordedLinuxEnabled(timelineData.laneContexts)
  const visibleSource = source
  const [pgSection, setPgSection] = useState<PostgresSection>(pgSectionOf(opened.current.view))
  const [statementLens, setStatementLens] = useState<StatementLens>(statementLensOf(opened.current.pgLens))
  // Kronika's own statements stay hidden until the reader includes them.
  const [monitorQueries, setMonitorQueries] = useState(false)
  const [planLens, setPlanLens] = useState<PlanLens>(planLensOf(opened.current.pgLens))
  const [relationLens, setRelationLens] = useState<RelationLens>(relationLensOf(pgSectionOf(opened.current.view), opened.current.pgLens))
  const [relationLevel, setRelationLevel] = useState<RelationGroup>(opened.current.pgLevel)
  const [relationFilters, setRelationFilters] = useState<Readonly<Record<string, string>>>(() => relationFiltersOf(opened.current))
  const [relationSelectedKey, setRelationSelectedKey] = useState<string | null>(() => relationSelectedKeyOf(opened.current))
  const activeRelationLens = relationLensOf(pgSection, relationLens)
  const relationSection = pgSection === "tables" || pgSection === "indexes"
  const activeRelation = source === "postgresql" && relationSection
  const [lens, setLens] = useState<Lens>(opened.current.lens)
  const [processSummary, dispatchProcessSummary] = useReducer(processSummaryReducer, EMPTY_PROCESS_SUMMARY)
  const [find, setFind] = useState(opened.current.find)
  const [searchRequest, setSearchRequest] = useState<SearchRequestState>(IDLE_SEARCH_REQUEST)
  const [order, setOrder] = useState<TableOrder | null>(opened.current.sort)
  const [selectedKey, setSelectedKey] = useState<string | null>(opened.current.row)
  const [inspectorPanel, setInspectorPanel] = useState<InspectorPanel>(opened.current.panel)
  useEffect(() => {
    if (osEnabled || (source !== "host" && source !== "processes")) return
    setSource("postgresql")
    setFind("")
    setOrder(null)
    setSelectedKey(null)
    setInspectorPanel(null)
  }, [osEnabled, source])
  useEffect(() => {
    // A recording that neither configures nor holds PostgreSQL has no PostgreSQL tab.
    if (loading || error !== null || pgPresent || source !== "postgresql") return
    setSource(osEnabled ? "host" : "events")
    setFind("")
    setOrder(null)
    setSelectedKey(null)
    setInspectorPanel(null)
  }, [error, loading, osEnabled, pgPresent, source])
  const [mobileSearch, setMobileSearch] = useState(false)
  const [inspectorDetailRoot, setInspectorDetailRoot] = useState<HTMLElement | null>(null)
  const [inspectorChartRoot, setInspectorChartRoot] = useState<HTMLElement | null>(null)
  const [entityChartAvailable, setEntityChartAvailable] = useState(false)
  const [inspectorDetailTitle, setInspectorDetailTitle] = useState<string | null>(null)
  const inspectorDismiss = useRef<(() => void) | null>(null)
  const [timelineLane, setTimelineLane] = useState<string | null>(opened.current.lane)
  // A direct link chooses the initial metric. Switching tables must not change the shared chart.
  const [timelineEntry, setTimelineEntry] = useState(opened.current)
  const [selectedFinding, setSelectedFinding] = useState<Finding | null>(null)
  const [eventScope, setEventScope] = useState<readonly Finding[] | null>(null)
  const [findingRow, setFindingRow] = useState<DataRow | null>(null)
  const [systemFocus, setSystemFocus] = useState<Finding | null>(null)
  const context = useMemo(() => selectedFinding === null ? null : entityContext(selectedFinding, findingRow, t), [findingRow, selectedFinding, t])
  const clearEntityContext = useCallback(() => {
    setSelectedFinding(null)
    setEventScope(null)
    setFindingRow(null)
    setSystemFocus(null)
  }, [])
  const [helpOpen, setHelpOpen] = useState(false)
  useEffect(() => { document.documentElement.classList.toggle("help-mode", helpOpen) }, [helpOpen])
  const [mcpOpen, setMcpOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [exportRange, setExportRange] = useState<ExportRange | null>(null)
  const exportTrigger = useRef<HTMLButtonElement>(null)
  const mcpTrigger = useRef<HTMLButtonElement>(null)
  const exportActive = useRef(false)
  // WebKit does not always move activeElement when a button is clicked, so
  // the real initiator is tracked from pointer/key interaction as well.
  useEffect(() => trackOpeners(), [])
  const setExportActive = useCallback((active: boolean) => {
    exportActive.current = active
    setExportBusy(active)
  }, [])
  const closeExport = useCallback(() => {
    if (exportActive.current) return
    setExportOpen(false)
    setExportRange(null)
  }, [])
  // The dialog owns focus restoration on every close path, including
  // navigation that closes it without a dismiss gesture.
  const dismissExport = useCallback(() => {
    if (exportActive.current) return
    closeExport()
  }, [closeExport])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { persistentStorage.setItem("kronika.theme", theme) } catch {}
  }, [theme])
  // Host sections read the same hour: switching resource tabs must not refetch.
  const baseViewKey = visibleSource === "host" ? "host" : visibleSource === "processes" ? "processes" : visibleSource === "postgresql" ? `postgresql:${pgSection}` : "events"
  const viewKey = pgSection === "statements" && visibleSource === "postgresql"
    ? `${baseViewKey}:${statementLens}`
    : pgSection === "plans" && visibleSource === "postgresql" ? `${baseViewKey}:${planLens}` : baseViewKey
  const foregroundView = visibleSource === "host" && cgroupTableSection(systemMetric) !== null ? `${viewKey}:${cgroupTableSection(systemMetric)}` : visibleSource === "processes"
    ? `${viewKey}:${lens}`
    : activeRelation ? `${viewKey}:${activeRelationLens}:${relationLevel}` : viewKey
  const foregroundKey = `${hour ?? "pending"}:${foregroundView}`
  const eventsReady = useCallback(() => {
    if (hour === null || visibleSource !== "events") return
    foregroundReadyKey.current = foregroundKey
    setBackgroundReadyHour(hour)
  }, [foregroundKey, hour, visibleSource])
  const activeCgroupSection = visibleSource === "host" ? cgroupTableSection(systemMetric) : null
  const viewRequests = useMemo(() => {
    if (visibleSource === "host" && activeCgroupSection !== null) return [...(VIEW_REQUESTS.host ?? []), cgroupTableRequest(activeCgroupSection)]
    if (visibleSource === "processes") return [
      ...TIMELINE_REQUESTS,
      processRequest(lens),
      { section: "pg_stat_activity" },
      { section: "instance_metadata" },
      ...(lens === "tree" ? [{ section: "os_meminfo" }] : []),
    ]
    if (visibleSource === "postgresql" && pgSection === "statements") return [...TIMELINE_REQUESTS, statementRequest(statementLens), ...POSTGRESQL_CONTEXT_REQUESTS]
    if (visibleSource === "postgresql" && pgSection === "plans") return [
      ...TIMELINE_REQUESTS,
      planRequest(planLens),
      ...POSTGRESQL_CONTEXT_REQUESTS,
    ]
    if (activeRelation && visibleSource === "postgresql") {
      return [...TIMELINE_REQUESTS, relationRequest(relationSectionOf(pgSection), activeRelationLens, relationLevel), ...POSTGRESQL_CONTEXT_REQUESTS]
    }
    return VIEW_REQUESTS[baseViewKey] ?? []
  }, [activeCgroupSection, activeRelation, activeRelationLens, baseViewKey, lens, pgSection, planLens, relationLevel, statementLens, visibleSource])
  const [segments, setSegments] = useState<readonly SegmentBound[]>([])
  const densePattern = viewRequests.some((request) => request.pageSize !== undefined) ? find.trim() : ""
  const denseCandidate = viewRequests.find((request) => request.pageSize !== undefined)
  const denseSurface = denseCandidate === undefined ? null : searchSurfaceForSection(denseCandidate.section)
  const denseSearchValid = densePattern === "" || denseSurface === null || parseSearch(densePattern, denseSurface, {
    grouped: denseCandidate !== undefined && "group" in denseCandidate && denseCandidate.group !== undefined && denseCandidate.group !== "object",
  }).ok
  const requestedSnapshots = viewRequests.filter((request) => request.section !== "health" && (request.pageSize === undefined || denseSearchValid)).map((request) => request.pageSize !== undefined && request.section === context?.logicalName
    ? { ...request, typeIds: [context.typeId] } : request)
  const snapshotGroups = snapshotRequestGroups(segments, cursor, requestedSnapshots)
  const denseLoad = snapshotGroups.flatMap((group) => group.requests
    .filter((request) => request.pageSize !== undefined)
    .map((request) => ({ anchor: group.anchor, request })))[0]
  const denseRequest = denseLoad?.request
  const ordinaryGroups = snapshotGroups
    .map((group) => ({
      anchor: group.anchor,
      requests: group.requests.filter((request) => request.pageSize === undefined),
    }))
    .filter((group) => group.requests.length !== 0)
  const pageContext = denseRequest !== undefined && context?.logicalName === denseRequest.section ? context : null
  const statementScope = statementScopeFor({
    context,
    focus: selectedFinding !== null && selectedFinding.logicalName === "pg_stat_statements" && selectedFinding.timestamp === cursor ? findingRow : null,
    pattern: find,
    rows: currentSnapshot.data.sections.pg_stat_statements ?? [],
    selectedKey,
    show: monitorQueries,
  })
  const denseOptions = denseRequest === undefined
    ? undefined
    : initialPageOptions(denseRequest, pageContext, densePattern, relationFilters, denseRequest.section === "pg_stat_statements" ? statementScope.scope : undefined)
  const requestOrder = visibleSource === "processes" ? order ?? processTableDefaultOrder(lens) : order
  const snapshotTarget = snapshotGroups.length === 0
    ? null
    : snapshotTargetKey(snapshotGroups, cursor, requestOrder, denseOptions)
  const retainsDenseRows = denseRequest !== undefined
    && currentSnapshot.cursor === cursor
    && currentSnapshot.denseSection === denseRequest.section
  const retainsCurrentView = snapshotTarget !== null && currentSnapshot.owner === foregroundKey
  const currentData = snapshotRowsVisible(currentSnapshot.target, snapshotTarget, currentSnapshot.owner, foregroundKey, retainsDenseRows)
    ? currentSnapshot.data
    : EMPTY_DATA
  const data = useMemo(() => viewData(timelineData, currentData), [currentData, timelineData])
  const environment = useMemo(() => recordedEnvironmentFromContexts(timelineData.laneContexts) ?? recordedEnvironment(data, cursor), [cursor, data, timelineData.laneContexts])
  const drawn = useRef<number | null>(null)
  const selectedHour = useRef(hour)
  selectedHour.current = hour
  const refreshRequested = useRef(false)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const refreshAwaitingSnapshot = useRef(false)
  const segmentsRef = useRef(segments)
  segmentsRef.current = segments
  const pendingRefresh = useRef<{
    readonly timeline: TimelineData
    readonly previousCursor: number
    readonly previousSegments: readonly SegmentBound[]
  } | null>(null)
  const finishRefresh = useCallback((succeeded: boolean) => {
    if (!refreshRequested.current) return
    const pending = pendingRefresh.current
    const foregroundAlreadyLoaded = refreshAwaitingSnapshot.current
    if (succeeded && pending !== null) {
      drawn.current = pending.timeline.hour
      setAvailableHours(pending.timeline.availableHours)
      setSegments(pending.timeline.segments)
      setServerVersion(pending.timeline.kronikaVersion ?? null)
      setServerBuild(pending.timeline.kronikaBuild ?? null)
      setTimelineData((current) => withTimelineLanes(hourOf(pending.timeline), {
        contexts: current.laneContexts,
        points: current.lanePoints,
      }))
      setBackgroundTimeline(pending.timeline)
      if (!foregroundAlreadyLoaded) setSnapshotReloadVersion((version) => version + 1)
    } else if (pending !== null) {
      setSegments(pending.previousSegments)
      setCursor(pending.previousCursor)
    }
    pendingRefresh.current = null
    refreshRequested.current = false
    refreshAwaitingSnapshot.current = false
    setRefreshing(false)
    setRefreshFailed(!succeeded)
  }, [])
  const refreshProgressAt = useRef(0)
  const beginRefresh = useCallback(() => {
    // Recover a silent request without interrupting a long, progressing stream.
    if (refreshRequested.current && !refreshIsInactive(refreshProgressAt.current)) return false
    if (neighborRequest.current !== null || drawn.current === null || drawn.current !== selectedHour.current) return false
    pendingRefresh.current = null
    refreshAwaitingSnapshot.current = false
    refreshRequested.current = true
    refreshProgressAt.current = Date.now()
    setRefreshing(true)
    setRefreshVersion((current) => current + 1)
    return true
  }, [])
  const requestRefresh = beginRefresh
  const chooseCursor = useCallback((next: number) => {
    neighborRequest.current?.abort()
    neighborRequest.current = null
    setNeighborPending(false)
    followsLatest.current = false
    setCursor(reportVisibleCursor(next, reportRange))
  }, [reportRange])
  const previousView = useRef(baseViewKey)
  useEffect(() => {
    if (hour === null) return
    clearEntityContext()
  }, [clearEntityContext, hour])
  useEffect(() => {
    const refresh = refreshRequested.current && hour !== null && drawn.current === hour
    if (!refresh) finishRefresh(false)
    if (hour !== null && drawn.current === hour && !refresh) return
    const controller = new AbortController()
    const requestedHour = hour ?? reportLatestHour(reportRange)
    setRefreshFailed(false)
    if (!refresh) {
      setBackgroundTimeline(null)
      setBackgroundReadyHour(null)
      setLoading(true)
      setRefreshing(false)
      setError(null)
      setLoadProgress({ received: 0, startedAt: Date.now() * 1_000, lastSeconds: readLastLoadSeconds() })
    }
    const loadStartedAt = Date.now() * 1_000
    void loadTimeline(requestedHour, controller.signal, (received) => {
      if (controller.signal.aborted) return
      const now = Date.now()
      if (refresh) {
        refreshProgressAt.current = now
        return
      }
      if (now - loadThrottle.current < 250) return
      loadThrottle.current = now
      setLoadProgress((current) => current === undefined ? current : { ...current, received })
    }, reportRange).then((timeline) => {
      if (controller.signal.aborted) return
      const asked = wanted.current
      wanted.current = null
      const latest = reportVisibleCursor(latestTimelineTimestamp(timeline), reportRange)
      if (refresh) {
        const selectedCursor = cursorClockValue.current.cursor
        pendingRefresh.current = { timeline, previousCursor: selectedCursor, previousSegments: segmentsRef.current }
        const next = refreshedCursor(selectedCursor, followsLatest.current, timeline)
        if (next !== selectedCursor) {
          setSegments(timeline.segments)
          setCursor(next)
          refreshAwaitingSnapshot.current = true
        } else {
          finishRefresh(true)
        }
      } else {
        drawn.current = timeline.hour
        setAvailableHours(timeline.availableHours)
        setHour(timeline.hour)
        setSegments(timeline.segments)
        setServerVersion(timeline.kronikaVersion ?? null)
        setServerBuild(timeline.kronikaBuild ?? null)
        setTimelineData(hourOf(timeline))
        setBackgroundTimeline(timeline)
        setSnapshotReloadVersion((version) => version + 1)
        setCurrentSnapshot(EMPTY_CURRENT_SNAPSHOT)
        followsLatest.current = asked === null || floorHour(asked) !== timeline.hour
        setCursor(followsLatest.current ? latest : asked ?? latest)
        setRefreshing(false)
        writeLastLoadSeconds((Date.now() * 1_000 - loadStartedAt) / 1_000_000)
      }
      setLoading(false)
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return
      if (refresh) {
        console.error("kronika: refresh failed", reason)
        finishRefresh(false)
        return
      }
      const fallback = requestedHour ?? floorHour(Date.now() * 1_000)
      drawn.current = fallback
      setHour(fallback)
      setSegments([])
      setTimelineData(EMPTY_DATA)
      setBackgroundTimeline(null)
      setBackgroundReadyHour(null)
      setCurrentSnapshot(EMPTY_CURRENT_SNAPSHOT)
      setCursor(reportVisibleCursor(fallback, reportRange))
      setError(reason instanceof Error ? reason.message : String(reason))
      setLoading(false)
    })
    return () => controller.abort()
  }, [finishRefresh, hour, refreshVersion, reportRange])
  const [snapshotRequest, setSnapshotRequest] = useState<SnapshotRequestState>(READY_SNAPSHOT_REQUEST)
  const [densePageState, setDensePageState] = useState<"idle" | "loading" | "error">("idle")
  const cursorState = visibleSnapshotRequest(snapshotRequest, snapshotTarget)
  const currentTableRequest = tableRequestPhase(cursorState, densePageState)
  const neighborSections = snapshotNavigationSections(visibleSource, pgSection, systemNavigationSections(systemMetric))
  const neighborKey = JSON.stringify([hour, cursor, foregroundKey, neighborSections])
  const neighborOwner = useRef(neighborKey)
  neighborOwner.current = neighborKey
  useEffect(() => {
    neighborRequest.current?.abort()
    neighborRequest.current = null
    setNeighborPending(false)
    setNeighborMissing(null)
    return () => neighborRequest.current?.abort()
  }, [neighborKey])
  const stepCursor = useCallback((direction: SnapshotDirection) => {
    if (hour === null || loading || refreshing
      || neighborRequest.current !== null || neighborSections.length === 0) return
    const controller = new AbortController()
    neighborRequest.current = controller
    setNeighborPending(true)
    setNeighborMissing(null)
    previewClock(null)
    const bounds = reportRange === null ? undefined : { from: reportRange.from, to: reportRange.toExclusive - 1 }
    const stale = () => controller.signal.aborted || neighborOwner.current !== neighborKey
    void loadSnapshotNeighbor(neighborSections, cursor, direction, controller.signal, bounds).then(async (neighbor) => {
      if (stale()) return
      if (neighbor === null) {
        setNeighborMissing(direction)
        return
      }
      const neighborHour = floorHour(neighbor.at)
      const known = segmentsRef.current.find((segment) => segment.id === neighbor.segmentId)
      if (neighborHour !== hour || known === undefined || known.maxTs < neighbor.at
        || !known.sections.some((section) => neighborSections.includes(section.logicalName))) {
        // A newly published segment may not exist in the hour catalog yet.
        // Discover its layouts before the normal cursor snapshot is planned.
        const timeline = await loadTimeline(neighborHour, controller.signal, undefined, reportRange)
        if (stale()) return
        if (timeline.hour !== neighborHour || !timeline.segments.some((segment) => segment.id === neighbor.segmentId)) throw new Error("snapshot neighbor segment is not available")
        if (neighborHour !== hour) {
          drawn.current = timeline.hour
          setHour(timeline.hour)
          setBackgroundReadyHour(null)
          setCurrentSnapshot(EMPTY_CURRENT_SNAPSHOT)
        }
        setAvailableHours(timeline.availableHours)
        setSegments(timeline.segments)
        setServerVersion(timeline.kronikaVersion ?? null)
        setServerBuild(timeline.kronikaBuild ?? null)
        setTimelineData((current) => neighborHour === hour
          ? withTimelineLanes(hourOf(timeline), { contexts: current.laneContexts, points: current.lanePoints })
          : hourOf(timeline))
        setBackgroundTimeline(timeline)
      }
      if (!stale()) {
        followsLatest.current = false
        setCursor(neighbor.at)
      }
    }).catch((reason: unknown) => {
      if (!stale()) console.error("kronika: snapshot navigation failed", reason)
    }).finally(() => {
      if (neighborRequest.current !== controller) return
      neighborRequest.current = null
      setNeighborPending(false)
    })
  }, [cursor, hour, loading, neighborKey, previewClock, refreshing, reportRange])
  const cursorNavigation = useMemo(() => ({ missing: neighborMissing, pending: neighborPending, step: stepCursor }), [neighborMissing, neighborPending, stepCursor])
  const snapshotGeneration = useRef(0)
  const densePage = useRef<{
    failed: string | undefined
    load: (cursor?: string) => void
  } | null>(null)
  useEffect(() => {
    const generation = ++snapshotGeneration.current
    const tracksInitialSearch = denseRequest !== undefined
      && denseSurface !== null
      && denseSearchValid
      && snapshotTarget !== null
      && (densePattern !== "" || (searchRequest.phase === "pending" && searchRequest.surface === denseSurface))
    const retainedSearchRows = denseRequest !== undefined
      && (retainsDenseRows || retainsCurrentView)
      && (denseRequest.section === "os_process"
        ? currentSnapshot.data.processes.length !== 0
        : (currentSnapshot.data.sections[denseRequest.section] ?? [])
          .some((row) => denseRequest.group === undefined || row.relation?.group === denseRequest.group))
    if (tracksInitialSearch && denseSurface !== null) {
      setSearchRequest(beginSearchRequest(denseSurface, retainedSearchRows))
    } else if (denseSurface === null || !denseSearchValid) {
      setSearchRequest(IDLE_SEARCH_REQUEST)
    }
    const completesRefresh = refreshAwaitingSnapshot.current
    densePage.current = null
    if (hour === null) {
      if (!completesRefresh) setCurrentSnapshot(EMPTY_CURRENT_SNAPSHOT)
      setSnapshotRequest({ target: snapshotTarget, phase: "missing" })
      setDensePageState("idle")
      if (completesRefresh) finishRefresh(false)
      return
    }
    if (backgroundTimeline === null || backgroundTimeline.hour !== hour) {
      setSnapshotRequest(beginSnapshotRequest(snapshotTarget))
      setDensePageState("idle")
      return
    }
    if (snapshotTarget === null) {
      if (!completesRefresh) setCurrentSnapshot(EMPTY_CURRENT_SNAPSHOT)
      setSnapshotRequest({ target: snapshotTarget, phase: "ready" })
      setDensePageState("idle")
      foregroundReadyKey.current = foregroundKey
      if (visibleSource !== "events") setBackgroundReadyHour(hour)
      if (completesRefresh) finishRefresh(true)
      return
    }
    setSnapshotRequest(beginSnapshotRequest(snapshotTarget))
    setDensePageState(denseRequest === undefined ? "idle" : "loading")
    const controller = new AbortController()
    const stale = () => controller.signal.aborted || generation !== snapshotGeneration.current
    const loadOrdinarySnapshot = (ordinary: readonly SnapshotRequestGroup[]): Promise<HourData> => loadSnapshotGroups(ordinary, cursor, controller.signal, requestOrder ?? undefined)
    const timer = setTimeout(() => {
      if (denseLoad === undefined) {
        void loadOrdinarySnapshot(ordinaryGroups)
        .then((incoming) => {
          if (stale()) return
          setCurrentSnapshot({ companionPending: false, cursor, data: incoming, denseSection: null, owner: foregroundKey, target: snapshotTarget })
          setSnapshotRequest((current) => settleSnapshotRequest(current, snapshotTarget, "ready"))
          foregroundReadyKey.current = foregroundKey
          setBackgroundReadyHour(hour)
          if (visibleSource === "processes") setProcessReadyHour(hour)
          if (completesRefresh) finishRefresh(true)
        })
        .catch((reason: unknown) => {
          if (stale()) return
          setSnapshotRequest((current) => settleSnapshotRequest(current, snapshotTarget, "missing"))
          if (completesRefresh) finishRefresh(false)
          console.error("kronika: snapshot at the cursor failed", reason)
        })
        return
      }
      const pagedRequest = denseLoad.request
      const base = ordinaryGroups.length === 0
        ? Promise.resolve(EMPTY_DATA)
        : loadOrdinarySnapshot(ordinaryGroups)
          .catch((reason: unknown) => {
            if (completesRefresh && visibleSource !== "processes") throw reason
            if (!controller.signal.aborted) console.error("kronika: snapshot companion failed", reason)
            return EMPTY_DATA
          })
      let inFlight = false
      const action = {
        failed: undefined as string | undefined,
        load: (pageCursor?: string) => {
          if (inFlight || stale()) return
          inFlight = true
          action.failed = undefined
          setDensePageState("loading")
          const tracksPageSearch = denseSurface !== null && (pageCursor === undefined ? tracksInitialSearch : densePattern !== "")
          if (tracksPageSearch && denseSurface !== null) {
            setSearchRequest(beginSearchRequest(denseSurface, pageCursor === undefined ? retainedSearchRows : true))
          }
          const options = {
            ...denseOptions,
            ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
          }
          const page = loadSnapshot(denseLoad.anchor.id, cursor, [pagedRequest], controller.signal, requestOrder ?? undefined, options)
          const loaded = (incoming: HourData, companion: HourData | null, awaitsCompanion = false) => {
            if (stale()) return
            setCurrentSnapshot((current) => ({
              companionPending: pageCursor === undefined
                ? awaitsCompanion
                : current.target === snapshotTarget && current.companionPending,
              cursor,
              data: pageCursor === undefined
                ? mergeSnapshotData(companion ?? EMPTY_DATA, incoming)
                : mergeSnapshotData(current.target === snapshotTarget ? current.data : EMPTY_DATA, incoming, pagedRequest.section),
              denseSection: pagedRequest.section,
              owner: foregroundKey,
              target: snapshotTarget,
            }))
            setDensePageState("idle")
            setSnapshotRequest((current) => settleSnapshotRequest(current, snapshotTarget, "ready"))
            foregroundReadyKey.current = foregroundKey
            setBackgroundReadyHour(hour)
            if (visibleSource === "processes") setProcessReadyHour(hour)
            if (tracksPageSearch) setSearchRequest(IDLE_SEARCH_REQUEST)
            if (completesRefresh && pageCursor === undefined) finishRefresh(true)
          }
          const failed = (reason: unknown) => {
            if (stale()) return
            action.failed = pageCursor
            setDensePageState("error")
            setSnapshotRequest((current) => settleSnapshotRequest(current, snapshotTarget, "ready"))
            if (tracksPageSearch && denseSurface !== null) {
              setSearchRequest({ phase: "error", retained: pageCursor !== undefined || retainedSearchRows, surface: denseSurface })
            }
            if (completesRefresh && pageCursor === undefined) finishRefresh(false)
            console.error("kronika: snapshot page failed", reason)
          }
          if (pageCursor === undefined && (visibleSource === "processes" || activeCgroupSection !== null)) {
            void page.then((incoming) => {
              loaded(incoming, null, ordinaryGroups.length !== 0)
              void base.then((companion) => {
                if (stale()) return
                setCurrentSnapshot((current) => current.target !== snapshotTarget ? current : {
                  ...current,
                  companionPending: false,
                  data: companion === EMPTY_DATA ? current.data : mergeSnapshotData(current.data, companion),
                })
              }).catch((reason: unknown) => {
                if (stale()) return
                setCurrentSnapshot((current) => current.target !== snapshotTarget ? current : { ...current, companionPending: false })
                console.error("kronika: snapshot companion failed", reason)
              })
            }).catch(failed).finally(() => { inFlight = false })
            return
          }
          void Promise.all([
            pageCursor === undefined ? base : Promise.resolve(null),
            page,
          ]).then(([companion, incoming]) => loaded(incoming, companion)).catch(failed)
            .finally(() => { inFlight = false })
        },
      }
      densePage.current = action
      action.load()
    }, foregroundReadyKey.current === foregroundKey ? 250 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [finishRefresh, foregroundKey, hour, snapshotReloadVersion, snapshotTarget])
  useEffect(() => {
    if (backgroundTimeline === null || backgroundTimeline.segments.length === 0
      || backgroundReadyHour !== backgroundTimeline.hour
      || hour !== backgroundTimeline.hour) return
    const controller = new AbortController()
    void loadTimelineLanes(backgroundTimeline, controller.signal, reportRange).then((lanes) => {
      if (controller.signal.aborted || backgroundTimelineRef.current !== backgroundTimeline) return
      setTimelineData((current) => withTimelineLanes(current, lanes))
      setSettledLanes({ timeline: backgroundTimeline, phase: "ready" })
    }).catch((reason: unknown) => {
      if (controller.signal.aborted || backgroundTimelineRef.current !== backgroundTimeline) return
      setSettledLanes({ timeline: backgroundTimeline, phase: "error" })
      console.error("kronika: timeline lanes failed", reason)
    })
    return () => controller.abort()
  }, [backgroundReadyHour, backgroundTimeline, hour, reportRange])
  const refreshReady = !loading && !neighborPending && cursorState !== "loading" && densePageState !== "loading"
  const timelinePhase: TimelineRequestPhase = backgroundTimeline?.segments.length === 0 ? "ready"
    : settledLanes?.timeline === backgroundTimeline ? settledLanes.phase
      : currentTableRequest === "error" ? "error" : "pending"
  useEffect(() => {
    if (KRONIKA_REPORT || instanceLabelRequest.current !== null || hour === null || !refreshReady
      || backgroundReadyHour !== hour || foregroundReadyKey.current !== foregroundKey) return
    const controller = new AbortController()
    instanceLabelRequest.current = controller
    apiFetch("/api/instance-label", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return
        const body: { database?: string | null } = await response.json()
        if (typeof body.database === "string" && body.database !== "") setDatabase(body.database)
      })
      .catch(() => {})
  }, [backgroundReadyHour, foregroundKey, hour, refreshReady])
  const automaticRefreshReady = useRef(refreshReady)
  automaticRefreshReady.current = refreshReady
  const refreshSchedule = useRef<ReturnType<typeof scheduleRefresh> | null>(null)
  useEffect(() => {
    if (KRONIKA_REPORT || hour === null) return
    const schedule = scheduleRefresh(hour, () => selectedHour.current === hour
      && automaticRefreshReady.current && requestRefresh())
    refreshSchedule.current = schedule
    return () => {
      schedule.dispose()
      refreshSchedule.current = null
    }
  }, [hour, requestRefresh])
  useEffect(() => { refreshSchedule.current?.resume() }, [hour, refreshReady, refreshing])
  const denseMetadata = currentData.snapshotRows[0]
  const loadMoreDense = useCallback(() => {
    const next = denseMetadata?.hasMore === true ? denseMetadata.nextCursor : null
    if (next != null) densePage.current?.load(next)
  }, [denseMetadata])
  const retryDense = useCallback(() => {
    const action = densePage.current
    if (action !== null) action.load(action.failed)
  }, [])

  useEffect(() => {
    const shortcuts = (event: KeyboardEvent) => {
      const action = overlayShortcut(event.key, keyboardTargetOwnsArrows(event.target), event.defaultPrevented)
      if (action === null || (action === "help" && exportActive.current)) return
      setHelpOpen((current) => action === "help" && !current)
      setMcpOpen(false)
      closeExport()
    }
    window.addEventListener("keydown", shortcuts)
    return () => window.removeEventListener("keydown", shortcuts)
  }, [closeExport])

  const contextRow = selectedFinding?.timestamp === cursor ? findingRow : null
  const allProcessRows = useMemo(() => snapshot(data.processes, cursor), [cursor, data.processes])
  const processRows = useMemo(() => contextualRows(allProcessRows, context?.logicalName === "os_process" ? context : null, contextRow), [allProcessRows, context, contextRow])
  const recordedTicksPerSecond = useMemo(() => {
    const metadata = (data.sections.instance_metadata ?? [])[0]
    return metadata === undefined ? null : asNumber(value(metadata, "clock_ticks_per_sec"))
  }, [data.sections])
  const ticksPerSecondCache = useRef<{ readonly hour: number; readonly value: number } | null>(null)
  const companionPending = visibleSource === "processes"
    && currentSnapshot.owner === foregroundKey
    && currentSnapshot.companionPending
    && (currentSnapshot.target === snapshotTarget || cursorState === "loading")
  if (hour !== null && recordedTicksPerSecond !== null) {
    ticksPerSecondCache.current = { hour, value: recordedTicksPerSecond }
  } else if (!companionPending) {
    ticksPerSecondCache.current = null
  }
  const ticksPerSecond = recordedTicksPerSecond
    ?? (companionPending && hour !== null && ticksPerSecondCache.current?.hour === hour ? ticksPerSecondCache.current.value : null)
  const memTotalKb = useMemo(
    () => asNumber(value(snapshot(data.sections.os_meminfo ?? [], cursor)[0] ?? null, "mem_total")),
    [cursor, data.sections.os_meminfo],
  )
  // The forest ignores entity context, so it must not rebuild when context changes.
  const processForest = useMemo(
    () => lens === "tree" ? buildProcessForest(allProcessRows, memTotalKb, ticksPerSecond) : null,
    [allProcessRows, lens, memTotalKb, ticksPerSecond],
  )
  const processTableRows = processForest ?? processRows
  const pgRows = useMemo(() => snapshot(data.activities, cursor), [cursor, data.activities])
  const linkedPids = useMemo(() => new Set(pgRows.flatMap((row) => {
    const pid = asNumber(value(row, "pid"))
    return pid === null || !postgresProcessesShared(data.laneContexts, row.segmentId) ? [] : [`${row.segmentId}:${pid}`]
  })), [data.laneContexts, pgRows])
  const selectedProcess = useMemo(
    () => processTableRows.find((row) => processKey(row) === selectedKey) ?? null,
    [processTableRows, selectedKey],
  )
  useEffect(() => {
    if (selectedFinding?.logicalName === "os_process" && findingRow !== null) {
      setSelectedKey(processKey(findingRow))
      setInspectorPanel("detail")
    }
  }, [findingRow, selectedFinding])
  useEffect(() => {
    if (selectedFinding === null) {
      setFindingRow(null)
      return
    }
    if (findingRow !== null && rowMatchesLocator(findingRow, selectedFinding)) return
    const loaded = resolveLocator(data, selectedFinding)?.row ?? null
    if (loaded !== null) {
      setFindingRow(loaded)
      return
    }
    const fields = findingProjection(selectedFinding)
    if (selectedFinding.typeId === "0" || fields.length === 0) {
      setFindingRow(null)
      return
    }
    setFindingRow(null)
    const controller = new AbortController()
    acceptResponse(loadSnapshot(
      selectedFinding.segmentId,
      selectedFinding.timestamp,
      [{ section: selectedFinding.logicalName, fields, typeId: selectedFinding.typeId }],
      controller.signal,
      undefined,
      { typeId: selectedFinding.typeId, rowOrdinal: selectedFinding.rowOrdinal, fullText: true },
    ), controller.signal, (incoming) => {
      setFindingRow(incoming.sections[selectedFinding.logicalName]?.[0] ?? null)
    })
    return () => controller.abort()
  }, [data, findingRow, selectedFinding])
  const pgFocus = selectedFinding !== null && selectedFinding.logicalName.startsWith("pg_") ? contextRow : null
  const joinedActivity = activityForProcess(selectedProcess, data.activities, data.laneContexts, cursor)
  const selectedPid = selectedProcess === null ? null : rawText(value(selectedProcess, "pid"))
  const processHistoryKey = hour === null || selectedPid === null ? null : JSON.stringify([hour, selectedPid])
  const processHistory = useHistoryRequest(processHistoryKey, refreshVersion,
    processHistoryKey === null || hour === null || selectedPid === null
      ? null
      : (signal) => loadSeries(hour, "os_process", { pid: selectedPid }, PROCESS_HISTORY_FIELDS, signal))
  const sharedNavigationTimestamps = useMemo(
    () => observationTimestamps(data.lanePoints, data.health),
    [data.health, data.lanePoints],
  )
  const navigationTimestamps = useMemo(() => {
    if (visibleSource === "processes") {
      const summary = processSummary.hour === hour ? processSummary.history : []
      return mergeObservationTimestamps(sharedNavigationTimestamps, summary, data.processes, processHistory.value ?? [])
    }
    if (visibleSource === "postgresql" && pgSection === "activity") {
      return mergeObservationTimestamps(sharedNavigationTimestamps, data.activities)
    }
    if (visibleSource === "postgresql" && pgSection === "vacuum") {
      return mergeObservationTimestamps(sharedNavigationTimestamps, data.sections.pg_stat_progress_vacuum ?? [])
    }
    return sharedNavigationTimestamps
  }, [data.activities, data.processes, data.sections.pg_stat_progress_vacuum, hour, pgSection, processHistory.value, processSummary.history, processSummary.hour, sharedNavigationTimestamps, visibleSource])
  const activeSearchSurface = source === "host" && activeCgroupSection !== null ? searchSurfaceForSection(activeCgroupSection) : searchSurfaceForLocation(source, pgSection)
  const visibleSearchRequest = searchRequestForSurface(searchRequest, activeSearchSurface)
  const applyFind = useCallback((next: string) => {
    if (next === find) return
    setFind(next)
    if (activeSearchSurface === null || denseSurface !== activeSearchSurface) return
    setSearchRequest(beginSearchRequest(activeSearchSurface, searchRowsAvailable(data, activeSearchSurface)))
  }, [activeSearchSurface, data, denseSurface, find])
  const navigateSearchSurface = useCallback((targetSurface: ReturnType<typeof searchSurfaceForLocation>, targetFind?: string) => {
    const next = findAfterSurfaceNavigation(activeSearchSurface, targetSurface, find, targetFind)
    if (next !== find) setFind(next)
    if (targetFind !== undefined && targetSurface !== null && next !== find) {
      setSearchRequest(beginSearchRequest(targetSurface, targetSurface === activeSearchSurface && searchRowsAvailable(data, targetSurface)))
      return
    }
    if (targetSurface !== activeSearchSurface) setSearchRequest(IDLE_SEARCH_REQUEST)
  }, [activeSearchSurface, data, find])
  const entrySource = sourceOf(timelineEntry.view)
  const timelinePrimary = entrySource === "postgresql" ? postgresTimelineLane(pgSectionOf(timelineEntry.view))
    : entrySource === "host" ? hostTimelineLane(timelineEntry.metric, environment)
    : entrySource === "events" ? "health"
    : timelineEntry.lens === "cpu" ? "cpu_busy" : timelineEntry.lens === "memory" ? "memory" : timelineEntry.lens === "disk" ? "io_stall"
    : data.lanePoints.some((point) => point.lane === "pg_running" && point.value !== null) ? "pg_running" : "health"
  const addressLane = timelineLane ?? (viewOf(source, pgSection) === timelineEntry.view && lens === timelineEntry.lens ? null : timelinePrimary)
  const address = useMemo(() => writeAddress({
    at: cursor === 0 ? null : cursor,
    view: viewOf(source, pgSection),
    viewOverrides,
    lens,
    pgLens: activeRelation
      ? activeRelationLens : source === "postgresql" && pgSection === "plans" ? planLens : statementLens,
    pgLevel: relationLevel,
    datid: relationFilters.datid ?? null,
    schema: relationFilters.schemaname ?? null,
    relid: relationFilters.relid ?? null,
    indexrelid: relationFilters.indexrelid ?? null,
    tablespaceOid: relationFilters.tablespace_oid ?? null,
    sort: order,
    row: activeRelation
      ? relationSelectedKey
      : source === "host" || source === "processes" || source === "postgresql" || source === "events" ? selectedKey : null,
    panel: inspectorPanel,
    find,
    metric: source === "host" ? systemMetric : null,
    lane: addressLane,
  }), [activeRelation, activeRelationLens, cursor, find, inspectorPanel, lens, order, pgSection, planLens, relationFilters, relationLevel, relationSelectedKey, selectedKey, source, statementLens, systemMetric, addressLane, viewOverrides])
  const steps = useRef<string | null>(null)
  useEffect(() => {
    if (previousView.current !== baseViewKey) {
      previousView.current = baseViewKey
      if (order !== null) { setOrder(null); return }
    }
    if (loading) return
    const destination = historyAddress(address, window.location.pathname)
    const replace = replaceReportAddress.current
    replaceReportAddress.current = false
    if (window.location.pathname + window.location.search === destination) return
    const dragging = steps.current !== null && stepOf(steps.current) === stepOf(destination)
    steps.current = destination
    window["history"][replace || dragging ? "replaceState" : "pushState"]({}, "", destination)
  }, [address, baseViewKey, loading, order])
  useEffect(() => {
    const back = () => {
      const opening = readAddress(window.location.search)
      const openingAt = reportVisibleAt(opening.at, reportRange)
      const openingSource = sourceOf(opening.view)
      previousView.current = openingSource === "postgresql" ? `postgresql:${pgSectionOf(opening.view)}` : openingSource
      setSource(openingSource)
      setSystemMetric(opening.metric)
      setTimelineEntry(opening)
      setTimelineLane(opening.lane)
      setPgSection(pgSectionOf(opening.view))
      setLens(opening.lens)
      setStatementLens(statementLensOf(opening.pgLens))
      setPlanLens(planLensOf(opening.pgLens))
      const openingSection = pgSectionOf(opening.view)
      setRelationLens(relationLensOf(openingSection, opening.pgLens))
      setRelationLevel(opening.pgLevel)
      setRelationFilters(relationFiltersOf(opening))
      setRelationSelectedKey(relationSelectedKeyOf(opening))
      setOrder(opening.sort)
      setSelectedKey(opening.row)
      setInspectorPanel(opening.panel)
      setFind(opening.find)
      setViewOverrides(withoutViewReset(opening.viewOverrides))
      setSearchRequest(IDLE_SEARCH_REQUEST)
      clearEntityContext()
      closeExport()
      if (openingAt !== null) {
        followsLatest.current = false
        wanted.current = openingAt
        setCursor(openingAt)
        setHour(floorHour(openingAt))
      } else if (KRONIKA_REPORT) {
        replaceReportAddress.current = true
        followsLatest.current = true
        wanted.current = null
        setLoading(true)
        setCursor(0)
        setHour(null)
      }
    }
    window.addEventListener("popstate", back)
    return () => window.removeEventListener("popstate", back)
  }, [clearEntityContext, closeExport, reportRange])
  const navigateRelation = useCallback((navigation: RelationNavigation) => {
    const nextSection = navigation.section === "pg_stat_user_tables" ? "tables" : "indexes"
    const crossing = nextSection !== pgSection
    const nextLens = relationLensOf(nextSection, activeRelationLens)
    navigateSearchSurface(searchSurfaceForSection(nextSection))
    setPgSection(nextSection)
    setRelationLens(nextLens)
    setRelationLevel(navigation.group)
    setRelationFilters(navigation.filters)
    setRelationSelectedKey(navigation.selectedKey)
    setOrder((current) => current !== null && !crossing && Object.hasOwn(relationRequest(navigation.section, nextLens, navigation.group).order ?? {}, current.column) ? current : null)
  }, [activeRelationLens, navigateSearchSurface, pgSection])
  const choosePgSection = useCallback((next: PostgresSection) => {
    const crossing = next !== pgSection
    if (crossing) {
      setSelectedKey(null)
      setInspectorPanel(null)
    }
    setRelationSelectedKey(null)
    navigateSearchSurface(searchSurfaceForSection(next))
    setPgSection(next)
    if (next !== "tables" && next !== "indexes") return
    setRelationLens((current) => relationLensOf(next, current))
    setRelationFilters((current) => relationFiltersForSection(current, next))
  }, [navigateSearchSurface, pgSection])
  const openRelated = useCallback((target: RelatedNavigation) => {
    // A related drill replaces any finding context.
    clearEntityContext()
    navigateSearchSurface(searchSurfaceForSection(target.section), target.expression)
    setSource("postgresql")
    setPgSection(target.section)
    if (target.section === "statements") setStatementLens("load")
    else setPlanLens("load")
    setSelectedKey(null)
    setInspectorPanel(null)
    setOrder(null)
  }, [clearEntityContext, navigateSearchSurface])
  const chooseRelationLens = useCallback((next: RelationLens) => {
    if (next !== relationLens) setOrder(null)
    setRelationLens(next)
  }, [relationLens])
  const changeHour = useCallback((next: number) => {
    followsLatest.current = true
    setHour(floorHour(next))
    closeExport()
  }, [closeExport])
  const selectProcess = useCallback((row: DataRow) => {
    setSelectedKey(processKey(row))
    setInspectorPanel("detail")
  }, [])
  const selectFinding = useCallback((finding: Finding, grouped: readonly Finding[] = [finding], openSource = false) => {
    followsLatest.current = false
    setCursor(reportVisibleCursor(finding.timestamp, reportRange))
    setFindingRow(null)
    if (grouped.length > 1) {
      setSelectedFinding(null)
      setEventScope(grouped)
      setInspectorPanel(null)
      navigateSearchSurface("events")
      setSource("events")
      return
    }
    const toJournal = !openSource && isDeadlockSignal(finding)
    setSelectedFinding(toJournal ? { ...finding } : finding)
    setEventScope(null)
    setOrder(null)
    const resolved = resolveLocator(data, finding)
    if (resolved !== null) setFindingRow(resolved.row)
    const route = toJournal ? "events" : findingRoute(finding)
    if (route === "processes") {
      navigateSearchSurface("os_process")
      setSource("processes")
      setLens(processLens(fieldNameForLocator(finding)))
      setSystemFocus(null)
      if (resolved !== null) {
        setSelectedKey(processKey(resolved.row))
        setInspectorPanel("detail")
      }
      return
    }
    if (route === "system") {
      navigateSearchSurface(null)
      setSource("host")
      setSystemFocus(finding)
      setInspectorPanel(null)
      return
    }
    if (route !== "events") {
      navigateSearchSurface(searchSurfaceForSection(route))
      setSource("postgresql")
      setPgSection(route)
      if (route === "statements") setStatementLens("load")
      if (route === "plans") setPlanLens("load")
      setSystemFocus(null)
      setFindingRow(resolved?.row ?? null)
      setInspectorPanel("detail")
      return
    }
    navigateSearchSurface("events", toJournal ? "" : undefined)
    setSource("events")
    setInspectorPanel("detail")
  }, [data, navigateSearchSurface, reportRange])
  const eventsPresent = data.findings.length !== 0
  const helpItems = visibleSource === "postgresql"
    ? HELP_POSTGRESQL
    : visibleSource === "events"
      ? HELP_EVENTS
      : visibleSource === "processes" ? HELP_PROCESS : HELP_SYSTEM
  const stretchPostgres = visibleSource === "postgresql" && pgSection !== "overview"
  const detailAvailable = selectedProcess !== null || inspectorDetailTitle !== null
  const inspectorOpen = inspectorPanel === "chart" || (inspectorPanel !== null && detailAvailable)
  const closeInspector = () => {
    inspectorDismiss.current?.()
    setInspectorPanel(null)
    if (visibleSource === "processes") setSelectedKey(null)
    if (visibleSource === "postgresql") {
      setSelectedKey(null)
      setRelationSelectedKey(null)
    }
    if (visibleSource === "events") setSelectedFinding(null)
  }
  const openChart = () => setInspectorPanel("chart")
  const openPortalDetail = useCallback(() => setInspectorPanel((current) => current ?? "detail"), [])
  const selectDetailKey = useCallback((key: string | null) => {
    setSelectedKey(key)
    if (key !== null) setInspectorPanel("detail")
  }, [])
  const selectRelationDetail = useCallback((key: string | null) => {
    setRelationSelectedKey(key)
    if (key !== null) setInspectorPanel("detail")
  }, [])
  // «Running» sessions open first wherever they were recorded; the other lanes stay one click away.
  const timelineActions = {
    disk: (point: import("./api").LanePoint) => {
      if (point.device === undefined) return
      clearEntityContext()
      navigateSearchSurface(null)
      setSource("host")
      setSystemMetric("device_busy")
      setSelectedKey(JSON.stringify(["disk", "1108001", [String(point.device.major), String(point.device.minor)]]))
      setInspectorPanel("detail")
      chooseCursor(point.timestamp)
    },
    locks: (timestamp: number) => {
      clearEntityContext()
      navigateSearchSurface("pg_locks")
      setSelectedKey(null)
      setInspectorPanel(null)
      setSource("postgresql")
      setPgSection("locks")
      setTimelineLane("pg_lock_waiting")
      chooseCursor(timestamp)
    },
  }
  const exportSelection = !KRONIKA_REPORT && exportOpen && hour !== null && exportRange !== null ? rangeOnHour(exportRange, hour) : null
  return <DisplayTimeScope hour={hour}><CursorNavigationContext value={cursorNavigation}><TimelineRequestContext value={timelinePhase}><TimelineActionsContext value={timelineActions}><main className={`app-shell flex h-dvh min-h-0 flex-col overflow-hidden${stretchPostgres ? " pg-table-shell" : ""}${inspectorOpen ? " inspector-open" : ""}${inspectorOpen && inspectorPanel === "chart" && !(entityChartAvailable && detailAvailable) ? " inspector-chart-open" : ""}${mobileSearch ? " mobile-search-open" : ""}`}>
    {data.syntheticDemo === true && <p className="pointer-events-none fixed bottom-2 left-2 z-[70] m-0 rounded border border-line3 bg-s1/95 px-2 py-1 font-sans text-[11px] font-medium tracking-[0.04em] text-fg3 shadow-sm" data-testid="demo-notice">{t("demo.synthetic")}</p>}
    <header className="topbar [.pg-table-shell>&]:flex-none">
      <span className="flex flex-none items-center text-accent2"><Activity aria-hidden="true" size={15} strokeWidth={2} /></span>
      <h1 title={serverVersion === null ? undefined : versionLabel(t("app.title"), serverVersion, serverBuild)}>{database === null ? t("app.title") : `${t("app.title")} — ${database}`}</h1>

      <nav aria-label={t("nav.sources")} className="source-tabs max-[760px]:overflow-x-auto">
        {osEnabled && <button aria-current={visibleSource === "host" ? "page" : undefined} className={visibleSource === "host" ? "source-active" : undefined} onClick={() => { navigateSearchSurface(null); setSystemFocus(null); setSelectedKey(null); setInspectorPanel(null); setSource("host") }} type="button">{t("nav.host")}</button>}
        {osEnabled && <button aria-current={visibleSource === "processes" ? "page" : undefined} className={visibleSource === "processes" ? "source-active" : undefined} data-testid="process-tab" onClick={() => { navigateSearchSurface("os_process"); setSelectedKey(null); setInspectorPanel(null); setSource("processes") }} type="button">{t("nav.processes")}</button>}
        {pgPresent && <button aria-current={visibleSource === "postgresql" ? "page" : undefined} className={visibleSource === "postgresql" ? "source-active" : undefined} onClick={() => { navigateSearchSurface(searchSurfaceForSection(pgSection)); setSelectedKey(null); setInspectorPanel(null); setSource("postgresql") }} type="button">{t("nav.postgresql")}</button>}
        <button aria-current={visibleSource === "events" ? "page" : undefined} className={visibleSource === "events" ? "source-active" : undefined} onClick={() => { navigateSearchSurface("events"); setEventScope(null); setSelectedFinding(null); setInspectorPanel(null); setSource("events") }} title={eventsPresent ? undefined : t("nav.no_data")} type="button">{t("nav.events")}</button>
      </nav>

      <span aria-hidden="true" className="top-sep" />
      <span className="top-label top-record-label">{t("top.record")}</span>
      <HourPicker availableHours={availableHours} changeHour={changeHour} hour={hour} locale={locale} t={t} visibleRange={reportRange} />
      <span aria-hidden="true" className="top-sep max-[760px]:hidden" />
      <div className="cursor-time max-[760px]:order-9">
        <span className="top-label max-[760px]:hidden">{t("top.cursor")}</span>
        <span data-testid="cursor-time" ref={cursorClock}>{cursor === 0 ? "—" : time.clock(cursor)}</span>
        {cursorState === "loading" && <span className="ml-2.5 flex flex-none items-center gap-1.5 font-sans text-xs text-fg3" data-testid="cursor-behind" role="status"><span aria-hidden="true" className="loading-ring animate-loading-spin motion-reduce:animate-none" />{t("status.updating")}</span>}
        {!loading && cursorState === "missing" && <span className="cursor-missing ml-2 font-sans text-xs text-warn" data-testid="cursor-behind">{t("status.error")}</span>}
        {refreshFailed && <span>{t("refresh.error")}</span>}
      </div>

      <div className="top-actions">
        <button aria-label={t("inspector.open_chart")} aria-pressed={inspectorPanel === "chart"} className="pill-button text-fg2" data-testid="charts-toggle" onClick={openChart} title={t("inspector.open_chart")} type="button"><ChartLine aria-hidden="true" size={14} /><span>{t("inspector.chart")}</span></button>
        {!KRONIKA_REPORT && <button aria-label={t("refresh.action")} className="icon-button" data-testid="refresh-action" disabled={refreshing || !refreshReady} onClick={requestRefresh} title={t("refresh.action")} type="button"><RotateCw aria-hidden="true" size={14} /></button>}
        {!KRONIKA_REPORT && <button aria-expanded={exportOpen} aria-haspopup="dialog" aria-label={t("export.open")} className="inline-flex h-7 flex-none cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-transparent px-2 font-sans text-sm font-medium text-fg3 transition-colors hover:bg-s3 hover:text-fg disabled:cursor-not-allowed disabled:opacity-45 max-[1180px]:w-7 max-[1180px]:px-0 coarse:h-11 coarse:min-w-11" data-testid="export-trigger" disabled={hour === null} onClick={() => { if (exportOpen) closeExport(); else { setExportRange((current) => current ?? (hour === null ? null : hourRange(hour))); setExportOpen(true); setMcpOpen(false); setHelpOpen(false) } }} ref={exportTrigger} title={t("export.open")} type="button"><Download aria-hidden="true" size={14} /><span className="max-[1400px]:hidden">{t("export.open")}</span></button>}
        <TimezoneSelect mode={time.mode} setMode={time.setMode} t={t} />
        <button aria-label={t("common.theme.switch")} className="icon-button" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} title={t(theme === "dark" ? "common.theme.light" : "common.theme.dark")} type="button">
          {theme === "dark" ? <Sun aria-hidden="true" size={14} /> : <Moon aria-hidden="true" size={14} />}
        </button>
        <div aria-label={t("locale.switch")} className="locale-switch" role="group">
          {(["ru", "en"] as const).map((choice) => <button aria-pressed={locale === choice} data-testid={`locale-${choice}`} key={choice} onClick={() => onLocale(choice)} type="button">{t(`locale.${choice}`)}</button>)}
        </div>
        {!KRONIKA_REPORT && <button aria-label={t("auth.logout")} className="icon-button disabled:cursor-wait disabled:opacity-45" data-testid="logout-action" disabled={exportBusy} onClick={() => { if (!exportActive.current) void logout() }} title={t("auth.logout")} type="button"><LogOut aria-hidden="true" size={14} /></button>}
        {!KRONIKA_REPORT && <button aria-expanded={mcpOpen} aria-label={t("mcp.open")} className="icon-button disabled:cursor-wait disabled:opacity-45" data-testid="mcp-trigger" disabled={exportBusy} onClick={() => { if (!exportActive.current) { setMcpOpen((current) => !current); setHelpOpen(false); closeExport() } }} ref={mcpTrigger} title={t("mcp.open")} type="button"><Plug aria-hidden="true" size={14} /></button>}
        <button aria-expanded={helpOpen} aria-label={t("help.open")} className="pill-button disabled:cursor-wait disabled:opacity-45" data-testid="help-trigger" disabled={exportBusy} onClick={() => { if (!exportActive.current) { setHelpOpen((current) => !current); setMcpOpen(false); closeExport() } }} title={t("help.open")} type="button"><CircleHelp aria-hidden="true" size={14} /><span className="max-[1400px]:hidden">{t("help.open.short")}</span></button>
      </div>
    </header>

    <ExportProvider selection={exportSelection}>
    <InspectorPortalProvider chartTarget={inspectorChartRoot} dismissRef={inspectorDismiss} onChartAvailable={setEntityChartAvailable} onOpen={openPortalDetail} onTitle={setInspectorDetailTitle} target={inspectorDetailRoot}>
    <section className="workspace flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-2.5 pb-2 pt-2 max-[760px]:px-2">
      <p aria-live="polite" className="absolute m-0 h-px w-px overflow-hidden whitespace-nowrap [clip-path:inset(50%)]">
        {t(`nav.${visibleSource}`)}
        {visibleSource === "postgresql" ? ` · ${t(`pg.section.${pgSection}`)}` : ""}
      </p>
      {!loading && error === null && hour !== null && <MobileControls filtered={find !== ""} onOpenChart={openChart} onSearch={setMobileSearch} searchOpen={mobileSearch} t={t} />}
      {loading && <HourSkeleton locale={locale} progress={loadProgress} t={t} />}
      {!loading && error !== null && <StateCard message={t("status.error")} />}
      {!loading && error === null && hour !== null && <Timeline cursor={cursor} environment={environment} findings={data.findings} health={data.health} hour={hour} lanePoints={data.lanePoints} locale={locale} navigationTimestamps={navigationTimestamps} onCursor={chooseCursor} onFinding={selectFinding} onSelectedLane={setTimelineLane} primaryLane={timelinePrimary} selectedLane={timelineLane} t={t} viewOverrides={viewOverrides} />}
    <div className="workspace-frame flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <section className={`workspace-view min-h-0 min-w-0 flex-1${stretchPostgres ? " pg-table-workspace flex flex-col overflow-hidden [&>.section-bar]:flex-none [&>.lensbar]:flex-none [&>[data-testid=table-paging]]:flex-none" : " overflow-auto"}${visibleSource === "processes" ? " process-workspace flex flex-col overflow-hidden" : ""}`}>
      {!loading && error === null && hour !== null && visibleSource === "host" && <SystemView segmentId={denseLoad?.anchor.id} densePageState={densePageState} metadata={denseMetadata} onLoadMore={loadMoreDense} onRetry={retryDense} onOrder={setOrder} onPattern={applyFind} order={order ?? undefined} pattern={find} searchRequest={visibleSearchRequest} environment={environment} context={context} contextRow={contextRow} cursor={cursor} data={data} focus={systemFocus} historyRevision={refreshVersion} hour={hour} locale={locale} metric={systemMetric} onContextClear={clearEntityContext} onCursor={chooseCursor} onMetric={(next) => { if (cgroupTableSection(next) !== cgroupTableSection(systemMetric)) { setOrder(null); setFind(""); setSelectedKey(null) }; setSystemMetric(next); const lane = hostTimelineLane(next, environment); if (lane !== "health") setTimelineLane(lane) }} onSelectedKey={selectDetailKey} requestPhase={currentTableRequest} selectedKey={selectedKey} t={t} />}
      {!loading && error === null && hour !== null && visibleSource === "processes" && <div className="s-grid s-grid--processes">
        <div className="ga-sec">
          <SectionBar
            title={t("nav.processes")}
            tabs={<>{(["tree", "cpu", "memory", "disk", "generic"] as const).map((choice) => <button aria-pressed={lens === choice} data-testid={`lens-${choice}`} key={choice} onClick={() => { if (choice !== lens) setOrder(null); setLens(choice) }} type="button">{t(`lens.${choice}`)}</button>)}</>}
            counters={<ProcessSummary cursor={cursor} dispatch={dispatchProcessSummary} enabled={processReadyHour === hour && foregroundReadyKey.current === foregroundKey} hour={hour} lens={lens} locale={locale} state={processSummary} t={t} />}
          />
        </div>
        <div className="ga-act"><ProcessesActivity refreshRevision={refreshVersion} cursor={cursor} hour={hour} locale={locale} onCursor={chooseCursor} onPattern={applyFind} t={t} ticksPerSecond={ticksPerSecond} /></div>
        <div className="ga-tbl">
          <div className="process-main grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] overflow-hidden">
            <ProcessTable contextLabel={lens !== "tree" && context?.logicalName === "os_process" ? context.label : undefined} densePageState={lens === "tree" ? "idle" : densePageState} finding={selectedFinding?.logicalName === "os_process" ? selectedFinding : null} findingField={selectedFinding?.logicalName === "os_process" ? fieldNameForLocator(selectedFinding) : null} lens={lens} linkedPids={linkedPids} locale={locale} metadata={lens === "tree" ? undefined : denseMetadata} onContextClear={clearEntityContext} onLoadMore={loadMoreDense} onOrder={setOrder} onPattern={applyFind} onRetry={retryDense} onSelect={selectProcess} order={requestOrder} pattern={find} requestPhase={currentTableRequest} rows={processTableRows} searchRequest={visibleSearchRequest} selectedKey={selectedKey} t={t} ticksPerSecond={ticksPerSecond} viewOverrides={viewOverrides} onViewOverride={(value) => setViewOverride("table", value)} />
          </div>
        </div>
      </div>}
      {!loading && error === null && hour !== null && visibleSource === "postgresql" && <PostgresView context={context} densePageState={densePageState} searchRequest={visibleSearchRequest} requestPhase={currentTableRequest} onContextClear={clearEntityContext} onLoadMore={loadMoreDense} onRetry={retryDense} onRelated={openRelated} onOrder={setOrder} onPattern={applyFind} onSelectedKey={selectDetailKey} order={order ?? undefined} pattern={find} cursor={cursor} data={data} focus={pgFocus} focusFinding={selectedFinding} historyRevision={refreshVersion} hour={hour} locale={locale} onCursor={chooseCursor} onPlanLens={(next) => { setOrder(null); setPlanLens(next) }} onRelationLens={chooseRelationLens} onRelationNavigate={navigateRelation} onRelationSelectedKey={selectRelationDetail} onSection={choosePgSection} onStatementLens={(next) => { setOrder(null); setStatementLens(next) }} planLens={planLens} relationFilters={relationFilters} relationLens={activeRelationLens} relationLevel={relationLevel} relationSelectedKey={relationSelectedKey} section={pgSection} segments={segments} selectedKey={selectedKey} statementLens={statementLens} monitorQueries={monitorQueries} onMonitorQueries={setMonitorQueries} statementScope={statementScope} t={t} />}
      {!loading && error === null && hour !== null && visibleSource === "events" && <EventsView cursor={cursor} data={data} loading={cursorState === "loading"} hour={hour} locale={locale} onCursor={chooseCursor} onFinding={selectFinding} onPattern={applyFind} onReady={eventsReady} onShowAll={() => { setEventScope(null); setSelectedFinding(null); setInspectorPanel(null) }} pattern={find} revision={refreshVersion} scope={eventScope} selected={selectedFinding} selectedRow={contextRow} t={t} viewOverrides={viewOverrides} onViewOverride={(value) => setViewOverride("events", value)} />}
    </section>

    {inspectorOpen && hour !== null && <Inspector
      dockable
      chart={<Timeline cursor={cursor} environment={environment} findings={data.findings} health={data.health} hour={hour} lanePoints={data.lanePoints} locale={locale} navigationTimestamps={navigationTimestamps} onCursor={chooseCursor} onFinding={selectFinding} onPreview={previewClock} onSelectedLane={setTimelineLane} presentation="inspector" primaryLane={timelinePrimary} selectedLane={timelineLane} t={t} />}
      detail={selectedProcess === null
        ? <div className="inspector-detail-slot" ref={setInspectorDetailRoot} />
        : <>
          <DetailDock activity={joinedActivity.row} cursor={cursor} hour={hour} lens={lens} locale={locale} onCursor={chooseCursor} process={selectedProcess} processHistory={processHistory.value?.length ? processHistory.value : [selectedProcess]} processHistoryStatus={processHistory.status} t={t} ticksPerSecond={ticksPerSecond} />
          {joinedActivity.row !== null && <InspectorRelatedPortal id="pg_stat_activity" identity={`process:${selectedPid ?? ""}`} label={t("pg.section.activity")}>
            <ActivityFacts activity={joinedActivity.row} activityTime={joinedActivity.snapshotTime} locale={locale} onRelated={openRelated} t={t} />
          </InspectorRelatedPortal>}
        </>}
      detailAvailable={detailAvailable}
      entityChart={<div className="inspector-chart-slot" ref={setInspectorChartRoot} />}
      entityChartAvailable={entityChartAvailable}
      onClose={closeInspector}
      onPanel={setInspectorPanel}
      panel={inspectorPanel ?? "chart"}
      t={t}
      title={selectedProcess === null ? inspectorDetailTitle ?? t("inspector.timeline") : `PID ${selectedPid ?? "—"}`}
    />}
    </div>
    </section>
    </InspectorPortalProvider>
    </ExportProvider>
    {!KRONIKA_REPORT && exportOpen && hour !== null && exportRange !== null && <ExportDialog availableHours={availableHours} cursor={cursor} hour={hour} initiator={exportTrigger} locale={locale} onActiveChange={setExportActive} onClose={dismissExport} onRange={setExportRange} range={exportRange} t={t} />}

    {helpOpen && <HelpPanel build={serverBuild} items={helpItems} onClose={() => setHelpOpen(false)} t={t} version={serverVersion} />}
    {!KRONIKA_REPORT && mcpOpen && <McpPanel database={database} initiator={mcpTrigger} onClose={() => setMcpOpen(false)} t={t} />}
  </main></TimelineActionsContext></TimelineRequestContext></CursorNavigationContext></DisplayTimeScope>
}

const LOAD_SECONDS_KEY = "kronika.hourload-seconds"

function readLastLoadSeconds(): number | null {
  try {
    const stored = persistentStorage.getItem(LOAD_SECONDS_KEY)
    if (stored === null) return null
    const seconds = Number(stored)
    return Number.isFinite(seconds) && seconds >= 1 ? seconds : null
  } catch {
    return null
  }
}

function writeLastLoadSeconds(seconds: number): void {
  try {
    persistentStorage.setItem(LOAD_SECONDS_KEY, String(Math.round(seconds * 10) / 10))
  } catch {}
}

function StateCard({ message }: { readonly message: string }) {
  return <div className="grid min-h-[calc(100dvh-40px)] place-items-center p-4">
    <div className="w-full max-w-[620px] rounded-[var(--radius-md)] border border-line2 bg-s1 px-3 py-3" data-testid="state-card" role="alert">
      <div className="flex items-center gap-2 border-l-2 border-accent pl-2.5"><span className="text-xs uppercase tracking-[.1em] text-fg4">KRONIKA</span><h2 className="text-sm">{message}</h2></div>
    </div>
  </div>
}

function initialPageOptions(
  request: SectionRequest,
  context: EntityContext | null,
  pattern: string,
  relationFilters: Readonly<Record<string, string>>,
  scope?: StatementScope,
): SnapshotOptions {
  const filters = request.group === undefined
      ? context === null ? undefined : sortedFilters(Object.fromEntries(context.identity))
      : Object.keys(relationFilters).length === 0 && request.filters === undefined
        ? undefined
        : sortedFilters({ ...relationFilters, ...request.filters })
  return {
    ...(filters === undefined ? {} : { filters }),
    ...(request.group === undefined && context !== null ? { typeId: context.typeId } : {}),
    ...(pattern === "" ? {} : { search: pattern }),
    ...(scope === undefined || scope === "all" ? {} : { scope }),
  }
}

function snapshotTargetKey(
  groups: readonly SnapshotRequestGroup[],
  cursor: number,
  order: TableOrder | null,
  options: SnapshotOptions | undefined,
): string {
  const keyed = (group: SnapshotRequestGroup) => {
    const sections = new Set(group.requests.map(({ section }) => section))
    const layouts = group.anchor.sections
      .filter(({ logicalName }) => sections.has(logicalName))
      .map(({ logicalName, typeId }) => [logicalName, typeId] as const)
      .sort(([leftName, leftType], [rightName, rightType]) => leftName.localeCompare(rightName) || leftType.localeCompare(rightType))
    return [group.anchor.id, layouts, group.requests] as const
  }
  return JSON.stringify([
    cursor,
    groups.map(keyed),
    order === null ? null : [order.column, order.descending],
    options ?? null,
  ])
}

function sortedFilters(filters: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(filters).sort(([left], [right]) => left.localeCompare(right)))
}

function statementLensOf(lens: PgLens): StatementLens {
  return lens === "per_call" || lens === "io" || lens === "resources" || lens === "stability" ? lens : "load"
}

function planLensOf(lens: PgLens): PlanLens {
  return lens === "timing" || lens === "io" || lens === "identity" ? lens : "load"
}

function relationSectionOf(section: PostgresSection): RelationSection {
  return section === "indexes" ? "pg_stat_user_indexes" : "pg_stat_user_tables"
}

function relationLensOf(section: PostgresSection, lens: PgLens): RelationLens {
  const relation = relationSectionOf(section)
  return isRelationLens(relation, lens) ? lens : relation === "pg_stat_user_tables" ? "access" : "usage"
}

function relationFiltersOf(address: ReturnType<typeof readAddress>): Readonly<Record<string, string>> {
  return Object.fromEntries([
    ["datid", address.datid],
    ["schemaname", address.schema],
    ["relid", address.relid],
    ["indexrelid", address.indexrelid],
    ["tablespace_oid", address.tablespaceOid],
  ].flatMap(([name, stored]) => stored === null ? [] : [[name, stored]]))
}

function relationSelectedKeyOf(address: ReturnType<typeof readAddress>): string | null {
  const section = pgSectionOf(address.view)
  return section === "tables" || section === "indexes" ? address.row : null
}

function searchRowsAvailable(data: HourData, surface: SearchSurface): boolean {
  if (surface === "os_process") return data.processes.length !== 0
  return (data.sections[surface]?.length ?? 0) !== 0
}

function relationFiltersForSection(filters: Readonly<Record<string, string>>, section: "tables" | "indexes"): Readonly<Record<string, string>> {
  if (section === "indexes") return filters
  const { indexrelid: _, ...tableFilters } = filters
  return tableFilters
}

function initialTheme(): Theme {
  try {
    const saved = persistentStorage.getItem("kronika.theme")
    if (saved === "dark" || saved === "light") return saved
  } catch {}
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"
}

function initialLocale(): Locale {
  try {
    const saved = persistentStorage.getItem("kronika.locale")
    if (saved === "ru" || saved === "en") return saved
  } catch {}
  for (const language of navigator.languages) {
    if (language.toLowerCase().startsWith("ru")) return "ru"
    if (language.toLowerCase().startsWith("en")) return "en"
  }
  return "en"
}

const root = document.getElementById("root")
if (root === null) throw new Error("Kronika UI root is missing")
installViewportCss()
const render = () => createRoot(root).render(<Kronika />)
if (KRONIKA_REPORT) {
  if (!installReportSupport(translation, (key) => persistentStorage.getItem(key))) render()
} else {
  void bootstrapSession().then(render)
}
