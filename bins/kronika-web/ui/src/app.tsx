import { translation } from "kronika:i18n"
import { Activity, ChartLine, CircleHelp, Download, LogOut, Moon, Plug, RotateCw, Sun } from "lucide-react"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { ProcessesActivity } from "./activity"
import { inspectorPanelForRow, pgSectionOf, readAddress, sourceOf, stepOf, viewOf, withoutViewReset, writeAddress, type InspectorPanel, type Source } from "./address"
import {
  fieldNameForLocator,
  hourOf,
  loadSeries,
  loadSnapshot,
  loadSnapshotGroups,
  loadSnapshotNeighbor,
  loadTimeline,
  loadTimelineLanes,
  mergeSnapshotData,
  POSTGRESQL_CONTEXT_REQUESTS,
  recordedEnvironmentFromContexts,
  resolveLocator,
  snapshotRequestGroups,
  TIMELINE_REQUESTS,
  viewData,
  withTimelineLanes,
  type DataRow,
  type Finding,
  type HourData,
  type SegmentBound,
  type SnapshotDirection,
  type SnapshotRequestGroup,
  type TimelineData,
} from "./api"
import { HELP_EVENTS, HELP_POSTGRESQL, HELP_PROCESS, HELP_SYSTEM } from "./app-help"
import {
  EMPTY_CURRENT_SNAPSHOT,
  EMPTY_DATA,
  initialLocale,
  initialPageOptions,
  initialTheme,
  planLensOf,
  processRequest,
  readLastLoadSeconds,
  relationFiltersForSection,
  relationFiltersOf,
  relationLensOf,
  relationSectionOf,
  relationSelectedKeyOf,
  searchRowsAvailable,
  snapshotTargetKey,
  statementLensOf,
  VIEW_REQUESTS,
  writeLastLoadSeconds,
  type CurrentSnapshot,
  type Theme,
} from "./app-state"
import { historyAddress } from "./build-mode"
import { CursorNavigationContext, snapshotNavigationSections } from "./cursor-navigation"
import { mergeObservationTimestamps, observationTimestamps } from "./cursor-timestamps"
import { isDeadlockSignal } from "./deadlock"
import { DetailDock, PROCESS_HISTORY_FIELDS } from "./detail"
import { ActivityFacts } from "./detail-activity"
import { loadDisplayTimeZone, saveDisplayTimeZone, type DisplayTimeZone } from "./display-time"
import { DisplayTimeProvider, DisplayTimeScope, useDisplayTime } from "./display-time-context"
import { entityContext, findingRoute } from "./entity-context"
import type { TableOrder } from "./entity-table"
import { EventsView } from "./events-view"
import { ExportProvider } from "./export-context"
import { ExportDialog } from "./export-dialog"
import { hourRange, rangeOnHour } from "./export-range"
import { HelpPanel, versionLabel, type Translate } from "./help"
import { useHistoryRequest } from "./history-request"
import { HourPicker } from "./hour-picker"
import {
  archiveErrorKey,
  catalogNotReady,
  hourSourceMap,
  latestSourceHour,
  loadArchiveSources,
  mergeArchiveHours,
  useArchiveProgress,
  type ArchiveSources,
} from "./archive"
import { HourSkeleton, type LoadProgress } from "./hour-skeleton"
import { Inspector, InspectorPortalProvider, InspectorRelatedPortal } from "./inspector"
import { keyboardTargetOwnsArrows, overlayShortcut } from "./keyboard"
import { Login } from "./login"
import { McpPanel } from "./mcp-connect"
import { MobileControls } from "./mobile-controls"
import { sampleAtOrBefore } from "./series-chart"
import { floorHour, interpolate, processKey, processLens, rawText, value, type Lens, type Locale } from "./model"
import { planRequest, statementRequest, type PlanLens, type StatementLens } from "./postgres-metrics"
import { relationRequest, type RelationGroup, type RelationLens, type RelationNavigation } from "./postgres-relations"
import { postgresTimelineLane, PostgresView, statementScopeFor, type PostgresSection } from "./postgres-view"
import { EMPTY_PROCESS_SUMMARY, ProcessSummary, processSummaryReducer, ProcessTable, processTableDefaultOrder } from "./process-table"
import { latestTimelineTimestamp, refreshedCursor, refreshIsInactive, scheduleRefresh } from "./refresh"
import { installReportSupport } from "./report-support"
import { reportLatestHour, reportVisibleAt, reportVisibleCursor, reportVisibleRange } from "./report-transport"
import { parseSearch } from "./search"
import { findAfterSurfaceNavigation, searchSurfaceForLocation, searchSurfaceForSection } from "./search-navigation"
import { beginSearchRequest, IDLE_SEARCH_REQUEST, searchRequestForSurface, type SearchRequestState } from "./search-request"
import { SectionBar } from "./section-bar"
import { apiFetch, bootstrapSession, getSessionSnapshot, logout, subscribeSession } from "./session"
import { activityForProcess, hasPostgresTelemetry, recordedLinuxEnabled } from "./source-availability"
import type { RelatedNavigation } from "./statement-navigation"
import { persistentStorage } from "./storage"
import {
  cgroupTableRequest,
  cgroupTableSection,
  hostTimelineLane,
  recordedEnvironment,
  systemNavigationSections,
  SystemView,
} from "./system-view"
import {
  beginSnapshotRequest,
  READY_SNAPSHOT_REQUEST,
  settleSnapshotRequest,
  snapshotRowsVisible,
  tableRequestPhase,
  visibleSnapshotRequest,
  type SnapshotRequestState,
} from "./table-request"
import { Timeline, TimelineActionsContext, TimelineRequestContext, type TimelineRequestPhase } from "./timeline"
import { TimezoneSelect } from "./timezone-select"
import { installViewportCss } from "./viewport"
import { useViewOverrides, useAppOverlays } from "./app-controls"
import { useProcessRows } from "./app-processes"
import { useFindingRow } from "./use-finding-row"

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
  const { viewOverrides, setViewOverrides, setViewOverride } = useViewOverrides()
  const [reportRange] = useState(() => KRONIKA_REPORT ? reportVisibleRange() : null)
  const initialAt = reportVisibleAt(opened.current.at, reportRange)
  const replaceReportAddress = useRef(true)
  // Skip one address write right after popstate restoration so Back/Forward entries stay intact.
  const skipPopstateKey = useRef<string | null>(null)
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
  const [archiveSources, setArchiveSources] = useState<ArchiveSources | null>(null)
  const [archiveSourcesVersion, setArchiveSourcesVersion] = useState(0)
  const [loadCancelled, setLoadCancelled] = useState(false)
  const [catalogWaiting, setCatalogWaiting] = useState(false)
  const [catalogUnavailable, setCatalogUnavailable] = useState(false)
  const hourLoadController = useRef<AbortController | null>(null)
  const archiveEnabled = !KRONIKA_REPORT && archiveSources?.archive.enabled === true
  const archiveLatestHour = useMemo(() => archiveEnabled ? latestSourceHour(archiveSources.hours) : null, [archiveEnabled, archiveSources])
  const archiveTargetHour = hour ?? archiveLatestHour
  const archiveProgressState = useArchiveProgress(archiveEnabled, archiveTargetHour, loading && !loadCancelled)
  const archiveSourcesRef = useRef(archiveSources)
  archiveSourcesRef.current = archiveSources
  const archiveProgressRef = useRef(archiveProgressState.progress)
  archiveProgressRef.current = archiveProgressState.progress
  const archiveProgressFailedRef = useRef(archiveProgressState.failed)
  archiveProgressFailedRef.current = archiveProgressState.failed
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
  const {
    helpOpen, setHelpOpen, mcpOpen, setMcpOpen, mcpTrigger,
    exportOpen, setExportOpen, exportBusy, exportRange, setExportRange,
    exportTrigger, exportActive, setExportActive, closeExport, dismissExport,
  } = useAppOverlays()
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { persistentStorage.setItem("kronika.theme", theme) } catch {}
  }, [theme])
  // Host sections read the same hour: switching resource tabs must not refetch.
  const baseViewKey = visibleSource === "host" ? "host" : visibleSource === "processes" ? "processes" : visibleSource === "postgresql" ? `postgresql:${pgSection}` : "events"
  const viewKey = pgSection === "statements" && visibleSource === "postgresql"
    ? `${baseViewKey}:${statementLens}`
    : pgSection === "plans" && visibleSource === "postgresql" ? `${baseViewKey}:${planLens}` : baseViewKey
  const foregroundView = visibleSource === "host" && cgroupTableSection(systemMetric, timelineData.availableSections) !== null ? `${viewKey}:${cgroupTableSection(systemMetric, timelineData.availableSections)}` : visibleSource === "processes"
    ? `${viewKey}:${lens}`
    : activeRelation ? `${viewKey}:${activeRelationLens}:${relationLevel}` : viewKey
  const foregroundKey = `${hour ?? "pending"}:${foregroundView}`
  const eventsReady = useCallback(() => {
    if (hour === null || visibleSource !== "events") return
    foregroundReadyKey.current = foregroundKey
    setBackgroundReadyHour(hour)
  }, [foregroundKey, hour, visibleSource])
  const activeCgroupSection = visibleSource === "host" ? cgroupTableSection(systemMetric, timelineData.availableSections) : null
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
      setArchiveSourcesVersion((version) => version + 1)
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
    if (error !== null) return false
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
  }, [error])
  const requestRefresh = beginRefresh
  const cancelLoad = useCallback(() => {
    hourLoadController.current?.abort()
    hourLoadController.current = null
    if (selectedHour.current !== null) followsLatest.current = false
    refreshRequested.current = false
    refreshAwaitingSnapshot.current = false
    pendingRefresh.current = null
    setRefreshing(false)
    setCatalogWaiting(false)
    setCatalogUnavailable(false)
    setLoadCancelled(true)
    setLoading(false)
    setError(null)
  }, [])
  const retryLoad = useCallback(() => {
    drawn.current = null
    refreshRequested.current = false
    refreshAwaitingSnapshot.current = false
    pendingRefresh.current = null
    setError(null)
    setLoadCancelled(false)
    setCatalogWaiting(false)
    setCatalogUnavailable(false)
    setLoading(true)
    if (followsLatest.current) {
      wanted.current = null
      setHour(null)
    }
    setRefreshVersion((version) => version + 1)
  }, [])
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
    if (KRONIKA_REPORT) return
    const controller = new AbortController()
    loadArchiveSources(controller.signal).then((next) => {
      if (!controller.signal.aborted) setArchiveSources(next?.archive.enabled === true ? next : null)
    }).catch(() => {
      // A failed refresh shouldn't erase the calendar's source labels.
    })
    return () => controller.abort()
  }, [archiveSourcesVersion, refreshVersion])
  const archiveCatalogPending = archiveEnabled && (archiveSources?.archive.catalog === "waiting" || archiveSources?.archive.catalog === "refreshing")
  useEffect(() => {
    if (!archiveCatalogPending) return
    const timer = setInterval(() => setArchiveSourcesVersion((version) => version + 1), 2_000)
    return () => clearInterval(timer)
  }, [archiveCatalogPending])
  useEffect(() => {
    const status = archiveProgressState.progress?.archive
    if (status !== undefined) setArchiveSources((current) => current === null || current.archive === status ? current : { ...current, archive: status })
  }, [archiveProgressState.progress])
  useEffect(() => {
    if (error !== null || loadCancelled) return
    const refresh = refreshRequested.current && hour !== null && drawn.current === hour
    if (!refresh) finishRefresh(false)
    if (hour !== null && drawn.current === hour && backgroundTimeline !== null && !refresh) return
    const controller = new AbortController()
    hourLoadController.current = controller
    const requestedHour = hour ?? reportLatestHour(reportRange)
    setRefreshFailed(false)
    if (!refresh) {
      setBackgroundTimeline(null)
      setBackgroundReadyHour(null)
      setLoading(true)
      setRefreshing(false)
      setError(null)
      setLoadCancelled(false)
      setCatalogUnavailable(false)
      setCatalogWaiting(false)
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
      if (!refresh && timeline.segments.length === 0) {
        const archiveStatus = archiveProgressRef.current?.archive ?? archiveSourcesRef.current?.archive
        if (catalogNotReady(archiveStatus) && !archiveProgressFailedRef.current) {
          setCatalogWaiting(true)
          setArchiveSourcesVersion((version) => version + 1)
          return
        }
      }
      setCatalogWaiting(false)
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
        setArchiveSourcesVersion((version) => version + 1)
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
    return () => {
      controller.abort()
      if (hourLoadController.current === controller) hourLoadController.current = null
    }
  }, [error, finishRefresh, hour, loadCancelled, refreshVersion, reportRange])
  useEffect(() => {
    if (!catalogWaiting) return
    const archiveStatus = archiveProgressState.progress?.archive ?? archiveSources?.archive
    if (archiveProgressState.failed && catalogNotReady(archiveStatus)) {
      setCatalogWaiting(false)
      setCatalogUnavailable(true)
      setError("archive_progress_unavailable")
      setLoading(false)
      return
    }
    if (archiveStatus !== undefined && !catalogNotReady(archiveStatus)) {
      setCatalogWaiting(false)
      setRefreshVersion((version) => version + 1)
    }
  }, [archiveProgressState.failed, archiveProgressState.progress, archiveSources, catalogWaiting])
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
      if (error !== null) {
        setSnapshotRequest({ target: snapshotTarget, phase: "missing" })
        setDensePageState("idle")
        return
      }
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
  }, [finishRefresh, error, foregroundKey, hour, snapshotReloadVersion, snapshotTarget])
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
  automaticRefreshReady.current = error === null && refreshReady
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
  const companionPending = visibleSource === "processes"
    && currentSnapshot.owner === foregroundKey
    && currentSnapshot.companionPending
    && (currentSnapshot.target === snapshotTarget || cursorState === "loading")
  const { ticksPerSecond, processTableRows, linkedPids, selectedProcess } = useProcessRows({
    data, hour, cursor, context, contextRow, lens, selectedKey, companionPending,
  })
  useEffect(() => {
    if (selectedFinding?.logicalName === "os_process" && findingRow !== null) {
      setSelectedKey(processKey(findingRow))
      setInspectorPanel("detail")
    }
  }, [findingRow, selectedFinding])
  useFindingRow(data, selectedFinding, findingRow, setFindingRow)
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
  const mobileDiskPoint = addressLane === "disk_busy" || addressLane === "host_disk"
    ? sampleAtOrBefore(data.lanePoints.filter((point) => point.lane === "disk_busy" && (addressLane !== "host_disk" || point.device?.scope === 0 || point.value === null)), cursor)
    : null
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
    const skipKey = skipPopstateKey.current
    if (skipKey !== null) {
      skipPopstateKey.current = null
      if (stepOf(destination) === skipKey) return
    }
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
      } else {
        skipPopstateKey.current = stepOf(window.location.pathname + window.location.search)
        followsLatest.current = true
        wanted.current = null
        setError(null)
        const latestHour = availableHours.length === 0 ? hour : Math.max(...availableHours)
        if (latestHour !== null && latestHour !== hour) {
          setLoading(true)
          setHour(latestHour)
        } else if (latestHour !== null && backgroundTimeline !== null) {
          setCursor(latestTimelineTimestamp(backgroundTimeline))
        } else {
          setLoading(true)
          setCursor(0)
          setHour(null)
        }
      }
    }
    window.addEventListener("popstate", back)
    return () => window.removeEventListener("popstate", back)
  }, [availableHours, backgroundTimeline, clearEntityContext, closeExport, hour, reportRange])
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
    setLoadCancelled(false)
    setError(null)
    if (drawn.current !== floorHour(next)) setLoading(true)
    setHour(floorHour(next))
    closeExport()
  }, [closeExport])
  const pickerHours = useMemo(
    () => archiveEnabled ? mergeArchiveHours(availableHours, archiveSources.hours) : availableHours,
    [archiveEnabled, archiveSources, availableHours],
  )
  const hourSources = useMemo(
    () => archiveEnabled ? hourSourceMap(archiveSources.hours) : undefined,
    [archiveEnabled, archiveSources],
  )
  const selectProcess = useCallback((row: DataRow) => {
    setSelectedKey(processKey(row))
    setInspectorPanel(inspectorPanelForRow)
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
  const openPortalDetail = useCallback(() => setInspectorPanel(inspectorPanelForRow), [])
  const selectDetailKey = useCallback((key: string | null) => {
    setSelectedKey(key)
    if (key !== null) setInspectorPanel(inspectorPanelForRow)
  }, [])
  const selectRelationDetail = useCallback((key: string | null) => {
    setRelationSelectedKey(key)
    if (key !== null) setInspectorPanel(inspectorPanelForRow)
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
      <HourPicker availableHours={pickerHours} changeHour={changeHour} hour={hour ?? (loading ? archiveTargetHour : null)} hourSources={hourSources} locale={locale} t={t} visibleRange={reportRange} />
      <span aria-hidden="true" className="top-sep max-[760px]:hidden" />
      <div className="cursor-time max-[760px]:order-9">
        <span className="top-label max-[760px]:hidden">{t("top.cursor")}</span>
        <span data-testid="cursor-time" ref={cursorClock}>{cursor === 0 ? "—" : time.clock(cursor)}</span>
        {error === null && cursorState === "loading" && !loadCancelled && <span className="ml-2.5 flex flex-none items-center gap-1.5 font-sans text-xs text-fg3" data-testid="cursor-behind" role="status"><span aria-hidden="true" className="loading-ring animate-loading-spin motion-reduce:animate-none" />{t("status.updating")}</span>}
        {error === null && !loadCancelled && !loading && cursorState === "missing" && <span className="cursor-missing ml-2 font-sans text-xs text-warn" data-testid="cursor-behind">{t("status.error")}</span>}
        {refreshFailed && <span>{t("refresh.error")}</span>}
      </div>

      <div className="top-actions">
        <button aria-label={t("inspector.open_chart")} aria-pressed={inspectorPanel === "chart"} className="pill-button text-fg2" data-testid="charts-toggle" onClick={openChart} title={t("inspector.open_chart")} type="button"><ChartLine aria-hidden="true" size={14} /><span>{t("inspector.chart")}</span></button>
        {!KRONIKA_REPORT && <button aria-label={t("refresh.action")} className="icon-button" data-testid="refresh-action" disabled={refreshing || (error === null && !refreshReady)} onClick={() => { if (error !== null) retryLoad(); else requestRefresh() }} title={t("refresh.action")} type="button"><RotateCw aria-hidden="true" size={14} /></button>}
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
      {!loadCancelled && !loading && error === null && hour !== null && <MobileControls disk={mobileDiskPoint?.device === undefined ? null : { label: mobileDiskPoint.device.name ?? `${mobileDiskPoint.device.major}:${mobileDiskPoint.device.minor}`, onOpen: () => timelineActions.disk(mobileDiskPoint) }} filtered={find !== ""} onOpenChart={openChart} onSearch={setMobileSearch} searchOpen={mobileSearch} t={t} />}
      {loading && <HourSkeleton archiveProgress={archiveProgressState.progress} archiveProgressEnabled={archiveEnabled && !archiveProgressState.failed} locale={locale} onCancel={archiveEnabled ? cancelLoad : undefined} progress={loadProgress} t={t} />}
      {!loadCancelled && !loading && error === null && archiveEnabled && archiveSources?.archive.state === "offline" && <p className="m-0 flex flex-none items-center gap-2 rounded-t-[var(--radius-sm)] border border-line2 border-b-0 bg-s2 px-2.5 py-1.5 font-sans text-xs text-fg2" data-testid="archive-offline-status" role="status">{t("archive.offline_banner")}</p>}
      {!loading && loadCancelled && <StateCard message={t("archive.cancelled")} onRetry={retryLoad} retryLabel={t("archive.reopen")} role="status" testId="hour-cancelled-card" />}
      {!loading && !loadCancelled && error !== null && <StateCard detail={httpStatusDetail(error)} message={catalogUnavailable ? t("archive.error.catalog_unavailable") : archiveEnabled ? t(archiveErrorKey(archiveSources?.archive)) : t("status.error")} onRetry={retryLoad} retryLabel={t("refresh.action")} />}
      {!loadCancelled && !loading && error === null && hour !== null && <Timeline cursor={cursor} environment={environment} findings={data.findings} health={data.health} hour={hour} lanePoints={data.lanePoints} locale={locale} navigationTimestamps={navigationTimestamps} onCursor={chooseCursor} onFinding={selectFinding} onSelectedLane={setTimelineLane} primaryLane={timelinePrimary} selectedLane={timelineLane} t={t} viewOverrides={viewOverrides} />}
    <div className="workspace-frame flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <section className={`workspace-view min-h-0 min-w-0 flex-1${stretchPostgres ? " pg-table-workspace flex flex-col overflow-hidden [&>.section-bar]:flex-none [&>.lensbar]:flex-none [&>[data-testid=table-paging]]:flex-none" : " overflow-auto"}${visibleSource === "processes" ? " process-workspace flex flex-col overflow-hidden" : ""}`}>
      {!loadCancelled && <>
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
      </>}
    </section>

    {!loadCancelled && inspectorOpen && hour !== null && <Inspector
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

function StateCard({ detail, message, onRetry, retryLabel, role = "alert", testId = "state-card" }: {
  readonly detail?: string | undefined
  readonly message: string
  readonly onRetry?: () => void
  readonly retryLabel?: string
  readonly role?: "alert" | "status"
  readonly testId?: string
}) {
  return <div className="grid min-h-[calc(100dvh-40px)] place-items-center p-4">
    <div className="w-full max-w-[620px] rounded-[var(--radius-md)] border border-line2 bg-s1 px-3 py-3" data-testid={testId} role={role}>
      <div className="flex items-center gap-2 border-l-2 border-accent pl-2.5"><span className="text-xs uppercase tracking-[.1em] text-fg4">KRONIKA</span><h2 className="text-sm">{message}</h2></div>
      {detail !== undefined && <p className="m-0 mt-2 pl-2.5 font-mono text-xs text-fg3">{detail}</p>}
      {onRetry && retryLabel !== undefined && <button type="button" data-testid="state-card-retry" className="mt-3 min-h-8 rounded-[var(--radius-sm)] border border-line3 bg-s2 px-3 text-sm text-fg hover:bg-s3" onClick={onRetry}>{retryLabel}</button>}
    </div>
  </div>
}

function httpStatusDetail(message: string | null): string | undefined {
  const status = message?.match(/\bHTTP (\d{3})\b/)?.[1]
  return status === undefined ? undefined : `HTTP ${status}`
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
