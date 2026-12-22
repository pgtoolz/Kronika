import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { chartVariant, type ViewOverrides } from "./adaptive"
import type { DataRow, Finding, LanePoint } from "./api"
import { useCursorNavigation } from "./cursor-navigation"
import { CursorRow } from "./cursor-row"
import { useDisplayTime } from "./display-time-context"
import { groupMarks } from "./events-view"
import { useExportSelection } from "./export-context"
import { markTotals } from "./finding-presentation"
import type { Translate } from "./help"
import { keyboardTargetOwnsArrows, moveCursor } from "./keyboard"
import { compact, type Locale } from "./model"
import { emptyHourStatusKey } from "./refresh"
import { sampleAtOrBefore } from "./series-chart"
import { Tile } from "./tile"
import { Comparison } from "./timeline-comparison"
import { FindingMarker, groupFindings, groupTimedMarkers, LockGraphMarker } from "./timeline-markers"
import {
  compactLaneReading,
  exactValue,
  format,
  healthEvaluationAtOrBefore,
  healthTimelineSeries,
  LaneLabel,
  laneReading,
  PERCENT_LANES,
  shareOf,
  ThresholdStrip,
  timelineDecorations,
  timelineNavigationTimes,
  timelineRecordedTimes,
  toRecordedSeries,
  type SeriesPoint,
  type TimelineLane,
  type TimelineSeries,
} from "./timeline-series"
import { scaleRange, UPlotChart } from "./uplot-chart"
import { highHostCpu } from "./value-tone"
export {
  MARKER_CLUSTER_PX,
  type GroupedFinding,
  type FindingShape,
  LockGraphMarker,
  FindingMarker,
  groupTimedMarkers,
  groupFindings,
  findingTrack,
  findingShape,
} from "./timeline-markers"
export {
  timelineRecordedTimes,
  timelineNavigationTimes,
  sampleWindow,
  timelineDecorations,
  timelineSeriesHelpKey,
  ThresholdStrip,
  exactValue,
  healthEvaluationAtOrBefore,
  compactLaneReading,
  laneReading,
  healthTimelineSeries,
  healthThreshold,
} from "./timeline-series"

export type TimelinePresentation = "preview" | "inspector"
export type TimelineRequestPhase = "pending" | "ready" | "error"
export const TimelineRequestContext = createContext<TimelineRequestPhase>("ready")
export const TimelineActionsContext = createContext<{ readonly disk: (point: LanePoint) => void; readonly locks: (timestamp: number) => void } | null>(null)

// S6d: the state tile lays the lane strip out as a grid (14px column gap, 12px
// horizontal padding per side), so the old scrollWidth probe on the strip
// measured half-width cells and hid the readings of every non-primary lane.
// S6e: the column count decided here must match what the CSS renders —
// data-columns carries it to `.tile--state .timeline-lanes[data-columns="1"]`
// — and a cell of at least 120px fits the 11.5px name and the 15px reading
// side by side; below that the narrow-screen names/picker probe takes over.
export function laneGridColumns(slotWidth: number): 1 | 2 {
  return slotWidth > 300 ? 2 : 1
}

export function laneGridDensity(slotWidth: number): "full" | "fallback" {
  const columns = laneGridColumns(slotWidth)
  return (slotWidth - 24 - (columns - 1) * 14) / columns >= 120 ? "full" : "fallback"
}

export function Timeline({
  cursor,
  environment,
  findings,
  health,
  hour,
  lanePoints,
  locale,
  navigationTimestamps,
  onCursor,
  onFinding,
  onPreview,
  onSelectedLane,
  primaryLane = "health",
  presentation = "preview",
  selectedLane: controlledLane,
  t,
  viewOverrides,
}: {
  readonly cursor: number
  readonly environment: "machine" | "container" | null
  readonly findings: readonly Finding[]
  readonly health: readonly DataRow[]
  readonly hour: number
  readonly lanePoints: readonly LanePoint[]
  readonly locale: Locale
  readonly navigationTimestamps?: readonly number[] | undefined
  readonly onCursor: (timestamp: number) => void
  readonly onFinding: (finding: Finding, grouped?: readonly Finding[]) => void
  readonly onPreview?: ((timestamp: number | null) => void) | undefined
  readonly onSelectedLane?: ((lane: string) => void) | undefined
  readonly primaryLane?: string | undefined
  readonly presentation?: TimelinePresentation | undefined
  readonly selectedLane?: string | null | undefined
  readonly t: Translate
  readonly viewOverrides?: ViewOverrides | undefined
}) {
  const time = useDisplayTime()
  const requestPhase = useContext(TimelineRequestContext)
  const navigation = useCursorNavigation()
  const actions = useContext(TimelineActionsContext)
  const [focus, setFocus] = useState(true)
  const [comparing, setComparing] = useState(false)
  const [previewCursor, setPreviewCursor] = useState<number | null>(null)
  const displayCursor = presentation === "preview" ? cursor : previewCursor ?? cursor
  const preview = useCallback((timestamp: number | null) => {
    setPreviewCursor((current) => current === timestamp ? current : timestamp)
    if (presentation !== "preview") onPreview?.(timestamp)
  }, [onPreview, presentation])
  useEffect(() => {
    setPreviewCursor(null)
    onPreview?.(null)
  }, [cursor, hour, onPreview])
  useEffect(() => () => onPreview?.(null), [onPreview])
  const end = hour + 3_600_000_000
  const healthTrack = useMemo(() => healthTimelineSeries(health), [health])
  const lanes = useMemo<readonly TimelineLane[]>(() => {
    const of = (name: string) => lanePoints
      .filter((point) => point.lane === name)
      .map((point) => ({ segmentId: point.segmentId, timestamp: point.timestamp, value: point.value, ...(point.device === undefined ? {} : { device: point.device }) }))
    const one = (color: TimelineSeries["color"], field: string, points: readonly SeriesPoint[]): readonly [TimelineSeries] => [{ color, field, points }]
    const recorded = (name: string) => of(name).some((point) => point.value !== null)
    const lane = (color: TimelineSeries["color"], key: string): TimelineLane => ({ key, series: one(color, key, of(key)) })
    // Unknown scope cannot substitute host values for the container.
    const resources = environment === "container"
      ? [
        lane("cyan", recorded("cg_cpu_share") ? "cg_cpu_share" : "cg_cpu_cores"),
        lane("cyan", "cg_cpu_psi"),
        lane("cyan", recorded("cg_memory") ? "cg_memory" : "cg_memory_bytes"),
        lane("cyan", "cg_io_psi"),
        { key: "host_disk", series: one("cyan", "disk_busy", of("disk_busy").filter((point) => point.device?.scope === 0 || point.value === null)) },
      ]
      : environment === "machine"
        ? [lane("cyan", "cpu_busy"), lane("cyan", "cpu_stall"), lane("cyan", "memory"), lane("cyan", "io_stall"), lane("cyan", "disk_busy")]
        : []
    return [
      { key: "health", series: healthTrack.series, threshold: healthTrack.threshold },
      ...resources,
      lane("cyan", "pg_running"),
      lane("cyan", "pg_waiting"),
      lane("cyan", "pg_lock_waiting"),
      { key: "oldest_xact", series: one("cyan", "pg_oldest_xact", of("pg_oldest_xact")) },
    ].filter((candidate) => candidate.key === "pg_lock_waiting" && lanePoints.some((point) => point.locks !== undefined)
      || candidate.series.some((line) => line.points.some((point) => point.value !== null)))
  }, [environment, healthTrack, lanePoints])
  const [localLane, setLocalLane] = useState(primaryLane)
  const selectedLane = controlledLane === null ? primaryLane : controlledLane ?? localLane
  const setSelectedLane = (lane: string) => {
    if (controlledLane === undefined) setLocalLane(lane)
    onSelectedLane?.(lane)
  }
  const previousPrimary = useRef(primaryLane)
  useEffect(() => {
    if (previousPrimary.current === primaryLane) return
    previousPrimary.current = primaryLane
    if (controlledLane === undefined) setLocalLane(primaryLane)
  }, [controlledLane, primaryLane])
  // An explicit choice and a still-loading automatic lane keep their picker;
  // an automatic lane this recording never has falls back to the first recorded one.
  const selected = lanes.find((lane) => lane.key === selectedLane)
    ?? (typeof controlledLane === "string" || controlledLane === null && requestPhase !== "ready" ? { key: selectedLane, series: [] } : lanes[0])
  const choices = selected === undefined || lanes.some((lane) => lane.key === selected.key) ? lanes : [selected, ...lanes]
  // Each lane reserves room for its widest reading of the hour, so pointer
  // travel changes the numbers but never the strip layout.
  const widestReadings = useMemo(() => new Map(lanes.map((lane) => {
    const times = [...new Set(lane.series.flatMap((line) => line.points.map((point) => point.timestamp)))]
    const widest = (read: (lane: TimelineLane, cursor: number, locale: Locale, t: Translate) => string) =>
      times.reduce((longest, time) => { const candidate = read(lane, time, locale, t); return candidate.length > longest.length ? candidate : longest }, "")
    return [lane.key, { full: widest(laneReading), compact: widest(compactLaneReading) }]
  })), [lanes, locale, t])
  const selectedEmpty = selected !== undefined && selected.series.every((line) => line.points.length === 0)
  const laneTimes = useMemo(() => timelineNavigationTimes(lanes), [lanes])
  const cursorTimes = useMemo(
    () => navigation !== null
      ? timelineRecordedTimes(selected?.series ?? [])
      : navigationTimestamps ?? laneTimes,
    [laneTimes, navigation, navigationTimestamps, selected],
  )
  const [plotWidth, setPlotWidth] = useState(920)
  // A partly recorded hour opens on its recorded window (at most 60 % of the hour): the axis shows what exists.
  const markers = useMemo(() => groupFindings(findings), [findings])
  const axisWindow = useMemo<readonly [number, number] | undefined>(() => {
    if (presentation !== "preview") return undefined
    const first = cursorTimes[0]
    const last = cursorTimes.at(-1)
    if (first === undefined || last === undefined || last <= first || last - first > 0.6 * 3_600_000_000) return undefined
    const from = Math.min(Math.floor(first / 60_000_000) * 60_000_000, markers[0]?.start ?? first)
    return [from, hour + 3_600_000_000]
  }, [cursorTimes, hour, markers, presentation])
  const [start, stop] = axisWindow ?? [hour, end]
  const lockMarkers = useMemo(() => groupTimedMarkers(lanePoints.filter((point) => point.locks !== undefined).sort((a, b) => a.timestamp - b.timestamp), start, stop, plotWidth), [stop, start, lanePoints, plotWidth])
  useEffect(() => {
    const move = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || keyboardTargetOwnsArrows(event.target) || navigation === null && cursorTimes.length === 0) return
      event.preventDefault()
      if (navigation !== null) {
        preview(null)
        navigation.step(event.key === "ArrowRight" ? "next" : "previous")
        return
      }
      const timestamp = moveCursor(cursor, cursorTimes, event.key)
      if (timestamp !== cursor) onCursor(timestamp)
    }
    window.addEventListener("keydown", move)
    return () => window.removeEventListener("keydown", move)
  }, [cursor, cursorTimes, navigation, onCursor, preview])
  const recorded = useMemo(() => selected === undefined ? [] : toRecordedSeries(selected, locale, t, focus), [focus, locale, selected, t])
  const exportSelection = useExportSelection()
  const decorations = useMemo(() => {
    const drawn = timelineDecorations(lanes, selected?.series ?? [], hour, end)
    return exportSelection === null ? drawn : [...drawn, { from: exportSelection.from, to: exportSelection.to, tone: "selection" as const }]
  }, [exportSelection, end, hour, lanes, selected])
  const threshold = useMemo(() => selected?.threshold === undefined ? undefined : { below: selected.threshold, seriesId: "overall_health" }, [selected])
  const diskPoints = selected?.key === "disk_busy" || selected?.key === "host_disk"
    ? lanePoints.filter((point) => point.lane === "disk_busy" && (selected.key !== "host_disk" || point.device?.scope === 0 || point.value === null)) : []
  const diskPoint = sampleAtOrBefore(diskPoints, displayCursor)
  // The device button follows the committed cursor: pointer travel must not add or remove it.
  const diskAction = sampleAtOrBefore(diskPoints, cursor)
  const queuePoint = sampleAtOrBefore(lanePoints.filter((point) => point.lane === "disk_queue"), displayCursor)
  const queueReading = diskPoint?.device === undefined ? "" : ` · ${t("use.lane.disk_queue")} ${queuePoint?.timestamp === diskPoint.timestamp && queuePoint.value !== null ? compact(queuePoint.value, locale) : "—"}`
  const selectedReading = (selected === undefined ? "—" : laneReading(selected, displayCursor, locale, t)) + queueReading
  // Keep the selected reading in the legend; changing the metric must not move any row.
  const heroParts = useMemo(() => selected === undefined ? null : selected.series.map((line) => {
    const healthAt = selected.key === "health" ? healthEvaluationAtOrBefore(selected.series, displayCursor) : null
    const number = selected.key === "health" ? (healthAt === null ? null : exactValue(line.points, healthAt)) : sampleAtOrBefore(line.points, displayCursor)?.value ?? null
    return { field: line.field, color: line.color, label: selected.key === "health" ? t(`lane.health.${line.field}`) : t(`lane.${selected.key}.label`), value: number === null ? "—" : format(number, selected.key, locale) }
  }), [displayCursor, locale, selected, t])
  const heroPoint = selected === undefined ? null : sampleAtOrBefore(selected.series[0]?.points ?? [], displayCursor)?.value ?? null
  const markGroups = useMemo(() => groupMarks(findings, hour, t), [findings, hour, t])
  const totals = useMemo(() => markTotals(findings, hour), [findings, hour])
  const heroTone = selected?.key !== "health" || heroPoint === null ? undefined : heroPoint >= 80 ? "good" : heroPoint >= 50 ? "warning" : "critical"
  const diskTitle = diskPoint?.device === undefined ? "" : `${selectedReading} · ${diskPoint.device.major}:${diskPoint.device.minor}`
  const laneStrip = useRef<HTMLDivElement>(null)
  // S6e: data-columns must survive a render, so the measured slot width lives
  // in state; the layout effect keeps it in step with the tile before paint.
  const [laneSlotWidth, setLaneSlotWidth] = useState(0)
  useLayoutEffect(() => {
    const slot = laneStrip.current?.parentElement ?? null
    if (slot === null) return
    const width = slot.clientWidth
    setLaneSlotWidth((current) => (current === width ? current : width))
  }, [plotWidth, presentation])
  // The strip gives up detail in steps: readings of the other lanes go first,
  // the picker replaces the strip only when the lane names themselves clip.
  const [laneDensity, setLaneDensity] = useState<"full" | "names" | "picker">("full")
  const densityInputs = useRef("")
  const laneKeys = choices.map((lane) => lane.key).join(" ")
  useLayoutEffect(() => {
    if (presentation !== "preview" || previewCursor !== null) return
    const inputs = JSON.stringify([laneKeys, cursor, locale, plotWidth, selected?.key, selectedReading])
    const changed = inputs !== densityInputs.current
    densityInputs.current = inputs
    if (changed && laneDensity !== "full") {
      setLaneDensity("full")
      return
    }
    if (laneDensity === "picker") return
    if (laneGridDensity(laneSlotWidth) === "full") return
    const labels = laneStrip.current?.querySelectorAll<HTMLElement>(".timeline-lane-name, .timeline-lane-reading") ?? []
    if ([...labels].some((label) => label.scrollWidth > label.clientWidth + 1)) setLaneDensity(laneDensity === "full" ? "names" : "picker")
  }, [cursor, laneDensity, laneKeys, laneSlotWidth, locale, plotWidth, presentation, previewCursor, selected?.key, selectedReading])
  const compactPicker = laneDensity === "picker"
  const markerLayer = <>{selected?.key === "pg_lock_waiting" && lockMarkers.map((points) => <LockGraphMarker key={points[0]!.timestamp} points={points} onActivate={actions?.locks ?? onCursor} share={shareOf(points[0]!.timestamp, start, stop)} t={t} time={time.timestamp} />)}{selected?.key !== "pg_lock_waiting" && markers.map((marker, index) => {
    const first = marker.findings[0]
    if (first === undefined) return null
    return <FindingMarker
      key={`${first.timestamp}:${first.kind}:${index}`}
      marker={marker}
      onActivate={() => {
        if (first.timestamp !== cursor) onCursor(first.timestamp)
        onFinding(first, marker.findings)
      }}
      start={start}
      stop={stop}
      t={t}
      time={time.timestamp}
    />
  })}</>
  // The selected lane's recorded series decide the chart tile shape: a flat
  // series (min = max) collapses to one line instead of drawing an empty plot.
  const chartStats = useMemo(() => {
    let points = 0
    let total = 0
    let max: number | null = null
    let min: number | null = null
    for (const line of recorded) {
      for (const point of line.points) {
        if (point.value === null) continue
        points += 1
        total += point.value
        if (min === null || point.value < min) min = point.value
        if (max === null || point.value > max) max = point.value
      }
    }
    return { max, min, points, mean: points ? total / points : null }
  }, [recorded])
  const chartMode = chartVariant(chartStats, viewOverrides?.chart)
  if (selected === undefined) {
    return <section aria-busy={requestPhase === "pending"} className="flex h-[124px] min-h-[124px] flex-col items-center justify-center border-y border-line2 bg-s1 text-sm text-fg4" data-presentation={presentation} data-testid={`timeline-${requestPhase === "ready" ? "empty" : requestPhase}`}>
      <span role={requestPhase === "error" ? "alert" : requestPhase === "pending" ? "status" : undefined}>{t(requestPhase === "pending" ? "status.loading" : requestPhase === "error" ? "status.error" : findings.length === 0 ? emptyHourStatusKey(hour) : "status.no_data")}</span>
      {navigation !== null && <CursorRow cursor={cursor} cursorTimes={[]} onCursor={onCursor} navigation={navigation} reading="" t={t} />}
    </section>
  }
  const rail = (
    <div className="timeline-rail flex h-7 min-w-0 flex-none overflow-hidden border-b border-line2">
      {presentation === "inspector"
        ? <label className="timeline-metric-picker"><span>{t("inspector.timeline")}</span><select aria-label={t("inspector.timeline")} data-testid="timeline-metric-select" onChange={(event) => setSelectedLane(event.currentTarget.value)} value={selected.key}>{choices.map((lane) => <option key={lane.key} value={lane.key}>{t(`lane.${lane.key}.label`)}</option>)}</select></label>
        : <div className="timeline-lane-slot relative min-w-0 flex-1" data-compact={compactPicker || undefined} data-density={laneDensity}><div aria-hidden={compactPicker || undefined} data-columns={laneGridColumns(laneSlotWidth)} inert={compactPicker} ref={laneStrip} className="timeline-lanes flex min-w-0 flex-1 gap-0.5 overflow-hidden px-1">
          {choices.map((lane) => <LaneLabel
            warning={highHostCpu(lane.key, sampleAtOrBefore(lane.series[0]?.points ?? [], displayCursor)?.value)}
            help={`lane.${lane.key}.help`}
            key={lane.key}
            label={`lane.${lane.key}.label`}
            onSelect={() => setSelectedLane(lane.key)}
            primary={lane.key === selected.key}
            reading={presentation !== "preview" && lane.key === selected.key ? laneReading(lane, displayCursor, locale, t) : compactLaneReading(lane, displayCursor, locale, t)}
            fullReading={laneReading(lane, displayCursor, locale, t)}
            sizer={presentation === "preview" ? "" : widestReadings.get(lane.key)?.[lane.key === selected.key ? "full" : "compact"] ?? ""}
            t={t}
          />)}
        </div><div className="timeline-preview-picker min-w-0 flex-1 items-center gap-1 px-1">
          <select aria-label={t("inspector.timeline")} data-testid="timeline-preview-metric-select" onChange={(event) => setSelectedLane(event.currentTarget.value)} value={selected.key}>{choices.map((lane) => <option key={lane.key} value={lane.key}>{t(`lane.${lane.key}.label`)}</option>)}</select>
          <span className="timeline-preview-reading min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right text-sm tabular-nums text-fg" data-testid="timeline-preview-reading" title={selectedReading}>{selectedReading}</span>
        </div></div>}
      {diskAction?.device !== undefined && actions !== null && <button className="max-w-[120px] flex-none cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap border-0 border-l border-line2 bg-s2 px-2 font-mono text-sm text-accent3" data-testid="timeline-disk-detail" onClick={() => actions.disk(diskAction)} title={diskTitle} type="button">{diskAction.device.name ?? `${diskAction.device.major}:${diskAction.device.minor}`} ↗</button>}
    </div>
  )
  const chartProps = presentation === "preview" ? { seriesWidth: 1.4, axisFontSize: 11, grid: true } : {}
  const chart = (
    <UPlotChart
      {...chartProps}
      className="timeline-chart"
      cursor={displayCursor}
      decorations={decorations}
      hour={hour}
      locale={locale}
      markerLayer={markerLayer}
      navigationTimestamps={cursorTimes}
      window={axisWindow}
      onCursor={onCursor}
      onStep={navigation?.step}
      onPreview={preview}
      onPlotWidth={setPlotWidth}
      reading={selectedReading}
      series={recorded}
      stats={presentation === "inspector"}
      status={selectedEmpty ? <span role={requestPhase === "error" ? "alert" : "status"}>{t(requestPhase === "pending" ? "status.loading" : requestPhase === "error" ? "status.error" : "status.no_data")}</span> : undefined}
      t={t}
      testId="hour-timeline"
      threshold={threshold}
      variant={presentation}
    />
  )
  // Both chart tile forms (plot and collapsed flat line) carry the lane picker and the series legend.
  const timeX = (at: number) => `calc(var(--plot-left) + var(--plot-width) * ${(at - start) / Math.max(1, stop - start)})`
  const hoverAt = previewCursor !== null && previewCursor >= start && previewCursor <= stop && previewCursor !== cursor ? previewCursor : null
  const clock = (at: number, hover = false) => {
    if (selectedEmpty || chartMode === "flat" || at < start || at > stop || stop <= start) return null
    const left = timeX(at)
    return <span aria-hidden="true" className={hover ? "chart-clock chart-clock--hover" : "chart-clock"} style={{ left }}>
      <time style={{ left: `max(0px, calc(var(--clock-start, 184px) - ${left}))` }}>{time.clock(at)}</time>
    </span>
  }
  const sample = sampleAtOrBefore(selected.series[0]?.points ?? [], cursor)
  const focusedBounds = recorded[0]?.scale === "focus" && chartStats.min !== null && chartStats.max !== null
    ? scaleRange("focus", [chartStats.min, chartStats.max]).map((value) => format(value, selected.key, locale)).join(" – ") : ""
  const scaleControl = <button type="button" className="chart-action" data-testid="focus-scale" aria-pressed={focus} title={comparing || !focusedBounds ? t("chart.scale") : `${t("chart.scale")} · ${focusedBounds}`} onClick={() => setFocus(!focus)}>{focus ? t("chart.focus") : "0–100%"}</button>
  const tools = <>
    {PERCENT_LANES.has(selected.key) && selected.key !== "health" && scaleControl}
    {lanes.length > 1 && <button className="chart-action" type="button" data-testid="compare-series" onClick={() => setComparing(true)}>{t("chart.compare")}</button>}
  </>
  const chartHeadExtra = <>
    <label className="tile-lane-picker">
      <select aria-label={t("tile.lane")} data-testid="timeline-lane-select" onChange={(event) => setSelectedLane(event.currentTarget.value)} value={selected.key}>
        {choices.map((lane) => <option key={lane.key} value={lane.key}>{t(`lane.${lane.key}.label`)}</option>)}
      </select>
    </label>
    <span className="tile__legend" data-testid="tile-series-legend" data-tone={heroTone}>
      {heroParts?.map((part, index) => <span className="tile__legend-item" key={part.field}>
        <i aria-hidden="true" className="tile__dash" data-color={part.color} />
        {heroParts.length > 1 && part.label}
        <b data-testid={index === 0 ? "tile-hero-value" : undefined}>{part.value}</b>
      </span>)}
    </span>
    {recorded.length === 1 && chartStats.min !== null && chartStats.max !== null && chartStats.mean !== null && <>
      <span className="chart-samples" style={{ maxWidth: `max(0px, calc(${timeX(cursor)} - 264px))` }}>
        {sample && <time title={time.timestamp(sample.timestamp)}>{t("table.sample")} {time.clock(sample.timestamp)}</time>}
      </span>
      {hoverAt === null && <span className="chart-range" style={cursor > start + .7 * (stop - start)
        ? { left: 346, width: `max(0px, calc(${timeX(cursor)} - 396px))` }
        : { right: 10, width: `max(0px, min(100% - 350px, 100% - ${timeX(cursor)} - 54px))` }}>
        <span>min {format(chartStats.min, selected.key, locale)} · avg {format(chartStats.mean, selected.key, locale)} · max {format(chartStats.max, selected.key, locale)}</span>
      </span>}
    </>}
    {clock(cursor)}
    {hoverAt !== null && Math.abs(hoverAt - cursor) * plotWidth > 100 * (stop - start) && Math.min(hoverAt, cursor) > start + 0.12 * (stop - start) && clock(hoverAt, true)}
  </>
  if (presentation === "preview") {
    return (
      <section aria-busy={requestPhase === "pending"} aria-label={t("hour.range", { range: time.hourRange(hour).primary })} className={`timeline-shell timeline-shell--tiles timeline-shell--events${chartMode === "flat" ? " timeline-shell--flat" : ""} mt-2 flex flex-col overflow-hidden border-y border-line2 bg-s1 timeline-${presentation}`} data-export-from={exportSelection?.from} data-export-to={exportSelection?.to} data-presentation={presentation} data-lane={selected.key}
        style={laneSlotWidth > 0 && !compactPicker ? { minHeight: 44 + Math.ceil(choices.length / laneGridColumns(laneSlotWidth)) * 24 } : undefined}>
        <Tile kind="state" actions={tools} title={t("tile.state")} sub={time.clock(cursor)} testid="tile-state" t={t}>
          {rail}
        </Tile>
        {chartMode === "flat" ? (
          <>
            <Tile kind="chart" title={t(`lane.${selected.key}.label`)} value={selectedReading} sub={`${t("view.flat")} · min = max`} collapsed headExtra={chartHeadExtra} testid="tile-chart" t={t} />
            <CursorRow cursor={cursor} cursorTimes={cursorTimes} onCursor={onCursor} navigation={navigation} reading={selectedReading} t={t} />
          </>
        ) : (
          <Tile kind="chart" title={t(`lane.${selected.key}.label`)} headExtra={chartHeadExtra} {...(threshold !== undefined ? { sub: t("chart.threshold", { value: format(threshold.below, selected.key, locale) }) } : {})} testid="tile-chart" t={t}  actions={diskTitle ? <span className="tile__sub">{diskTitle}</span> : undefined}>
            {chart}
            {hoverAt !== null && <span className="chart-preview-line" aria-hidden="true" style={{ left: timeX(hoverAt) }} />}
            {presentation === "preview" && <ThresholdStrip cursor={cursor} minutes={totals.minutes} hour={hour} range={axisWindow} t={t} />}
            {presentation === "preview" && <CursorRow cursor={cursor} cursorTimes={cursorTimes} onCursor={onCursor} navigation={navigation} reading={selectedReading} t={t} />}
          </Tile>
        )}
        <Tile className="timeline-events" kind="events" sub={t("events.marked", { rows: totals.rows, signals: totals.signals })} testid="tile-events" title={t("tile.events")} t={t}>
          {markGroups.length === 0
            ? <p className="tile-empty" role="status">{t("events.marks.none")}</p>
            : <ul className="tile-list">{markGroups.map((group) => <li key={group.key}>
                <button className="tile-list__row" onClick={() => { const first = group.findings[0]; if (first !== undefined) onFinding(first, group.findings) }} type="button">
                  <time className="tile-list__time">{time.clock(group.findings[0]?.timestamp ?? cursor).slice(0, 5)}</time>
                  <span aria-hidden="true" className="tile-list__badge" data-kind={group.kind}>{group.kind === "event" ? "●" : "▲"}</span>
                  <span className="tile-list__label">{group.metric.label}</span>
                  <span className="tile-list__source">{group.source}</span>
                  <strong className="tile-list__count">×{group.findings.length}</strong>
                </button>
              </li>)}</ul>}
        </Tile>
        {comparing && <Comparison cursor={cursor} hour={hour} lanes={lanes} focus={focus} initial={selected.key} locale={locale} onClose={() => setComparing(false)} onCursor={onCursor} scaleControl={scaleControl} t={t} times={cursorTimes} />}
      </section>
    )
  }
  return (
    <section aria-busy={requestPhase === "pending"} aria-label={t("hour.range", { range: time.hourRange(hour).primary })} className={`timeline-shell mt-2 flex flex-col overflow-hidden border-y border-line2 bg-s1 timeline-${presentation}`} data-export-from={exportSelection?.from} data-export-to={exportSelection?.to} data-presentation={presentation}>
      {rail}
      {chart}
    </section>
  )
}
