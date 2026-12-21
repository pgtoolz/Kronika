import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { chartVariant, type ViewOverrides } from "./adaptive"
import { fieldNameForLocator, type DataRow, type Finding, type LanePoint } from "./api"
import { buildMetricSamples } from "./chart"
import { CursorRow } from "./cursor-row"
import { observationTimestamps } from "./cursor-timestamps"
import { useCursorNavigation } from "./cursor-navigation"
import { useDisplayTime } from "./display-time-context"
import { findingOrder, findingSummary, markTotals, summarizeFindings } from "./finding-presentation"
import { useExportSelection } from "./export-context"
import { LabelHelp, type Translate } from "./help"
import { keyboardTargetOwnsArrows, moveCursor, orderedRecordedTimes } from "./keyboard"
import { asNumber, compact, humanBytes, humanCores, humanDuration, humanPercent, type Locale, value } from "./model"
import { emptyHourStatusKey } from "./refresh"
import { sampleAtOrBefore, uncollectedStart } from "./series-chart"
import { highHostCpu } from "./value-tone"
import { UPlotChart, scaleRange, type ChartDecoration, type RecordedSeries } from "./uplot-chart"
import { groupMarks } from "./events-view"
import { Tile } from "./tile"

export const MARKER_CLUSTER_PX = 88
const FINDING_INTERVAL_US = 5 * 60_000_000

interface SeriesPoint {
  readonly segmentId: string
  readonly timestamp: number
  readonly value: number | null
  readonly device?: NonNullable<LanePoint["device"]>
}

export interface GroupedFinding {
  readonly start: number
  readonly composition: readonly { readonly count: number; readonly kind: Finding["kind"] }[]
  readonly findings: readonly Finding[]
}

interface TimelineSeries {
  readonly color: "cyan" | "amber" | "violet"
  readonly field: string
  readonly points: readonly SeriesPoint[]
}

interface TimelineLane {
  readonly key: string
  readonly series: readonly TimelineSeries[]
  readonly threshold?: number | undefined
}

export type FindingShape = "circle" | "diamond" | "triangle"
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

export function timelineRecordedTimes(series: readonly { readonly points: readonly { readonly timestamp: number }[] }[]): readonly number[] {
  return orderedRecordedTimes(series.flatMap((line) => line.points.map((point) => point.timestamp)))
}

export function timelineNavigationTimes(
  lanes: readonly { readonly series: readonly { readonly points: readonly { readonly timestamp: number }[] }[] }[],
): readonly number[] {
  return observationTimestamps(...lanes.flatMap((lane) => lane.series.map((line) => line.points)))
}

export function sampleWindow(lanes: readonly { readonly series: readonly { readonly points: readonly SeriesPoint[] }[] }[]): { readonly start: number; readonly end: number } | null {
  const timestamps = lanes.flatMap((lane) => lane.series)
    .flatMap((line) => line.points)
    .flatMap((point) => typeof point.value === "number" && Number.isFinite(point.value) ? [point.timestamp] : [])
  if (timestamps.length === 0) return null
  return { start: Math.min(...timestamps), end: Math.max(...timestamps) }
}

export function timelineDecorations(
  lanes: readonly { readonly series: readonly { readonly points: readonly SeriesPoint[] }[] }[],
  selected: readonly { readonly points: readonly SeriesPoint[] }[],
  hour: number,
  end: number,
  now = Date.now() * 1_000,
): readonly ChartDecoration[] {
  const available = sampleWindow(lanes)
  const output: ChartDecoration[] = []
  if (available !== null && available.start > hour) output.push({ from: hour, to: available.start, tone: "unavailable" })
  if (available !== null && available.end < end) output.push({ from: available.end, to: end, tone: "unavailable" })
  const future = uncollectedStart(selected.flatMap((line) => line.points), hour, now)
  if (future !== null && future < end) output.push({ from: future, to: end, tone: "future" })
  return output
}

export function timelineSeriesHelpKey(lane: string, field: string): string {
  return lane === "health" ? `lane.health.${field}.help` : `lane.${lane}.help`
}

function Comparison({ cursor, focus, hour, initial, lanes, locale, onClose, onCursor, scaleControl, t, times }: {
  readonly cursor: number
  readonly focus: boolean
  readonly hour: number
  readonly initial: string
  readonly lanes: readonly TimelineLane[]
  readonly locale: Locale
  readonly onClose: () => void
  readonly onCursor: (timestamp: number) => void
  readonly scaleControl: React.ReactNode
  readonly t: Translate
  readonly times: readonly number[]
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  const time = useDisplayTime()
  const [hover, setHover] = useState<number | null>(null)
  const [zoom, setZoom] = useState(false)
  const [keys, setKeys] = useState(() => [...new Set([initial, "io_stall", "oldest_xact", "disk_busy", ...lanes.map((lane) => lane.key)])]
    .filter((key) => lanes.some((lane) => lane.key === key)).slice(0, 3))
  const from = zoom ? Math.floor(cursor / FINDING_INTERVAL_US) * FINDING_INTERVAL_US : hour
  const to = from + (zoom ? FINDING_INTERVAL_US : 3_600_000_000)
  const navigationTimes = useMemo(() => times.filter((at) => at >= from && at < to), [from, times, to])
  const active = hover !== null && hover >= from && hover < to ? hover : cursor
  const rows = useMemo(() => keys.map((key) => {
    const lane = lanes.find((item) => item.key === key)
    const series = lane ? toRecordedSeries(lane, locale, t, focus).map((line) => ({
      ...line, tickAxis: "aligned" as const,
      points: line.points.filter((point) => point.timestamp >= from && point.timestamp < to),
    })) : []
    const values = series.flatMap((line) => line.points.flatMap(({ value }) => value === null ? [] : [value]))
    const bounds = scaleRange(series[0]?.scale ?? "nonnegative", values)
    return { key, lane, series, bounds }
  }), [focus, from, keys, lanes, locale, t, to])
  return <dialog aria-label={t("chart.compare")} className="comparison" data-testid="comparison" ref={dialog}
    onCancel={(event) => { event.preventDefault(); onClose() }} onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation() }}>
    <header>
      <strong>{t("chart.compare")} · <time>{time.clock(active)}</time></strong>
      {scaleControl}
      <button className="chart-action" type="button" aria-pressed={!zoom} onClick={() => setZoom(false)}>{t("chart.period")}</button>
      <button className="chart-action" type="button" aria-pressed={zoom} onClick={() => setZoom(true)}>{t("chart.window")}</button>
      <button className="chart-action" type="button" onClick={onClose}>{t("common.close")}</button>
    </header>
    {rows.map(({ key, lane, series, bounds }, index) => {
      const reading = lane ? laneReading(lane, active, locale, t) : "—"
      const sample = sampleAtOrBefore(lane?.series[0]?.points ?? [], active)
      return <div key={index} className="comparison-row">
        <div className="comparison-data">
          <select aria-label={`${t("chart.stats.series")} ${index + 1}`} value={key} onChange={(event) => {
            const next = event.currentTarget.value
            setKeys(keys.map((current, position) => position === index ? next : current === next ? key : current))
          }}>
            {!lane && <option value={key}>{t(`lane.${key}.label`)}</option>}
            {lanes.map(({ key }) => <option key={key} value={key}>{t(`lane.${key}.label`)}</option>)}
          </select>
          <b>{reading}</b>
          <time title={sample ? time.timestamp(sample.timestamp) : undefined}>{t("table.sample")} {sample ? time.clock(sample.timestamp) : "—"}</time>
          <span>{bounds.map((n) => format(n, key, locale)).join(" – ")}</span>
        </div>
        <div className="comparison-plot">
          <UPlotChart cursor={cursor} hour={hour} grid locale={locale} navigationTimestamps={navigationTimes}
            onCursor={onCursor} onPreview={setHover} reading={reading} series={series} seriesWidth={1.4} t={t}
            testId={`comparison-${index}`} variant="preview" window={[from, to]} />
          {active !== cursor && <span className="chart-preview-line" aria-hidden="true" style={{ left: `calc(var(--plot-left) + var(--plot-width) * ${(active - from) / (to - from)})` }} />}
        </div>
      </div>
    })}
  </dialog>
}

const PERCENT_LANES: ReadonlySet<string> = new Set(["health", "disk_busy", "host_disk", "cpu_busy", "cpu_stall", "memory", "io_stall", "cg_cpu_share", "cg_cpu_psi", "cg_memory", "cg_io_psi"])

function laneUnit(key: string, locale: Locale): string {
  if (PERCENT_LANES.has(key)) return "%"
  if (key === "oldest_xact" || key === "cg_memory_bytes") return ""
  if (key === "cg_cpu_cores") return locale === "ru" ? "ядра" : "cores"
  return locale === "ru" ? "количество" : "count"
}

function toRecordedSeries(lane: TimelineLane, locale: Locale, t: Translate, focus: boolean): readonly RecordedSeries[] {
  const percent = PERCENT_LANES.has(lane.key)
  const unit = laneUnit(lane.key, locale)
  return lane.series.map((line) => ({
    color: line.color,
    helpKey: timelineSeriesHelpKey(lane.key, line.field),
    id: line.field,
    label: lane.key === "health" ? t(`lane.health.${line.field}`) : t(`lane.${lane.key}.label`),
    labelKey: lane.key === "health" ? `lane.health.${line.field}` : `lane.${lane.key}.label`,
    points: line.points,
    pointsOnly: lane.key === "pg_lock_waiting",
    scale: !percent ? "nonnegative" : focus && lane.key !== "health" ? "focus" : "percent",
    tick: (number: number, place: Locale) => format(number, lane.key, place),
    unit,
    value: (number: number, place: Locale) => format(number, lane.key, place),
  }))
}

// Threshold crossings per minute under the chart: one bar per recorded minute, the cursor marked.
export function ThresholdStrip({ cursor, minutes, hour, range, t }: { readonly cursor: number; readonly minutes: readonly number[]; readonly hour: number; readonly range?: readonly [number, number] | undefined; readonly t: Translate }) {
  const total = minutes.reduce((sum, count) => sum + count, 0)
  const max = Math.max(1, ...minutes)
  const [start, stop] = range ?? [hour, hour + 3_600_000_000]
  const span = Math.max(1, stop - start)
  const at = (timestamp: number) => ((timestamp - start) / span) * 100
  const cursorX = at(cursor)
  return <div className="threshold-strip" data-testid="threshold-strip" title={t("chart.marks_per_minute")}>
    <span className="threshold-strip__label">{t("chart.crossings_short")}</span>
    <span className="threshold-strip__bars">{minutes.map((count, minute) => {
      const from = Math.max(start, hour + minute * 60_000_000)
      const to = Math.min(stop, hour + (minute + 1) * 60_000_000)
      if (to <= from) return null
      return <span aria-hidden="true" className="threshold-strip__bar" key={minute} style={{ height: `${count === 0 ? 0 : Math.max(12, (count / max) * 100)}%`, left: `${at(from)}%`, width: `${0.88 * (at(to) - at(from))}%` }} />
    })}{cursorX >= 0 && cursorX <= 100 && <span aria-hidden="true" className="threshold-strip__cursor" style={{ left: `${cursorX}%` }} />}</span>
    <strong className="threshold-strip__total">{total}</strong>
  </div>
}

function LaneLabel({ warning, label, help, fullReading, onSelect, primary, reading, sizer, t }: { readonly warning: boolean; readonly label: string; readonly help: string; readonly fullReading: string; readonly onSelect: () => void; readonly primary: boolean; readonly reading: string; readonly sizer: string; readonly t: Translate }) {
  const accessible = `${t(label)}: ${fullReading}${warning ? " · CPU ≥ 80%" : ""} · ${t("tile.show_in_chart")}`
  return <div data-warning={warning || undefined} data-primary={primary || undefined} className={`lane-label timeline-lane-label flex h-7 min-w-0 items-center gap-1.5 overflow-hidden rounded-t-[var(--radius-xs)] px-[7px] text-left font-sans text-xs font-medium text-fg3 hover:bg-accent-soft hover:text-accent3${primary ? " bg-s3 text-fg2 shadow-[inset_0_-2px_var(--color-accent)]" : ""}`} title={accessible}>
    <button aria-label={accessible} aria-pressed={primary} className="lane-select flex min-w-0 flex-auto cursor-pointer items-center gap-1.5 self-stretch overflow-hidden border-0 bg-transparent p-0 text-left [font-family:inherit]" onClick={onSelect} type="button">
      <span className="timeline-lane-name min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{t(label)}</span>
      <span className={`timeline-lane-reading ml-auto min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-right font-mono font-normal tabular-nums ${primary ? "text-md text-accent3" : "text-sm text-fg"}`}><span data-testid="lane-reading" title={reading}>{reading}</span><span aria-hidden="true">{sizer}</span></span>
    </button>
    <LabelHelp helpKey={help} iconOnly labelKey={label} t={t} />
  </div>
}

export function exactValue(points: readonly SeriesPoint[], cursor: number): number | null {
  const point = points.find((candidate) => candidate.timestamp === cursor)
  return point?.value ?? null
}

export function healthEvaluationAtOrBefore(
  series: readonly { readonly points: readonly { readonly timestamp: number }[] }[],
  cursor: number,
): number | null {
  let chosen: number | null = null
  for (const line of series) for (const point of line.points) {
    if (point.timestamp <= cursor && (chosen === null || point.timestamp > chosen)) chosen = point.timestamp
  }
  return chosen
}

function format(number: number, key: string, locale: Locale): string {
  if (key === "oldest_xact") return humanDuration(number * 1_000, locale)
  if (key === "pg_running" || key === "pg_waiting" || key === "pg_lock_waiting") return compact(number, locale)
  if (key === "cg_cpu_cores") return humanCores(number, locale)
  if (key === "cg_memory_bytes") return humanBytes(number, locale)
  return humanPercent(number, locale)
}

// An unselected health chip has no room for the three-part split: it shows
// the overall number alone; the split stays in the accessible name and title
// and appears when the lane is selected.
export function compactLaneReading(lane: TimelineLane, cursor: number, locale: Locale, t: Translate): string {
  if (lane.key !== "health") return laneReading(lane, cursor, locale, t)
  const line = lane.series.find((candidate) => candidate.field === "overall_health") ?? lane.series[0]
  if (line === undefined) return "—"
  const healthAt = healthEvaluationAtOrBefore(lane.series, cursor)
  const number = healthAt === null ? null : exactValue(line.points, healthAt)
  return number === null ? "—" : format(number, lane.key, locale)
}

export function laneReading(lane: TimelineLane, cursor: number, locale: Locale, t: Translate): string {
  const healthAt = lane.key === "health" ? healthEvaluationAtOrBefore(lane.series, cursor) : null
  return lane.series.map((line) => {
    const number = lane.key === "health" ? healthAt === null ? null : exactValue(line.points, healthAt) : sampleAtOrBefore(line.points, cursor)?.value ?? null
    const point = sampleAtOrBefore(line.points, cursor)
    const output = number === null ? "—" : format(number, lane.key, locale)
    if ((lane.key === "disk_busy" || lane.key === "host_disk") && point?.device !== undefined && number !== null) return `${output} · ${point.device.name ?? `${point.device.major}:${point.device.minor}`}`
    return lane.key === "health" ? `${t(`lane.health.${line.field}`)} ${output}` : output
  }).join(" · ")
}

export function LockGraphMarker({ points, onActivate, share, t, time }: { readonly points: readonly LanePoint[]; readonly onActivate: (timestamp: number) => void; readonly share: number; readonly t: Translate; readonly time: (timestamp: number) => string }) {
  const first = points[0]
  if (first === undefined) return null
  const label = (point: LanePoint) => `${time(point.timestamp)} · ${t("lane.pg_lock_waiting.graph", { waiting: point.locks!.waiting, blockers: point.locks!.blockers })}${point.locks!.prepared ? ` · ${t("lane.pg_lock_waiting.prepared")}` : ""}`
  const style = { left: `clamp(${MARKER_CLUSTER_PX / 2}px, ${share * 100}%, calc(100% - ${MARKER_CLUSTER_PX / 2}px))` }
  const className = "marker-button pointer-events-auto absolute top-1/2 z-[3] h-[18px] -translate-x-1/2 -translate-y-1/2 cursor-pointer text-warn focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-cursor"
  return points.length === 1
    ? <button aria-label={label(first)} className={`${className} w-[18px] border-0 bg-transparent p-0`} data-testid="lock-graph-marker" onClick={(event) => { event.stopPropagation(); onActivate(first.timestamp) }} onPointerDown={(event) => event.stopPropagation()} onPointerUp={(event) => event.stopPropagation()} style={style} title={label(first)} type="button">◆</button>
    : <select aria-label={t("lane.pg_lock_waiting.graphs", { count: points.length })} className={`${className} w-16 rounded border border-line3 bg-s2 px-1 text-[10px] tabular-nums`} data-testid="lock-graph-cluster" onChange={(event) => {
      const timestamp = Number(event.currentTarget.value)
      event.currentTarget.value = ""
      onActivate(timestamp)
    }} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onPointerUp={(event) => event.stopPropagation()} style={style} value="">
      <option disabled value="">◆ +{points.length}</option>
      {points.map((point) => <option key={point.timestamp} value={point.timestamp}>{label(point)}</option>)}
    </select>
}

export function FindingMarker({ marker, onActivate, start, stop, t, time = String }: { readonly marker: GroupedFinding; readonly onActivate: () => void; readonly t: Translate; readonly start: number; readonly stop: number; readonly time?: (timestamp: number) => string }) {
  const activate = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault()
    event.stopPropagation()
    onActivate()
  }
  const first = marker.findings[0]
  if (first === undefined) return null
  const count = marker.composition.reduce((total, item) => total + item.count, 0)
  const displayKind = marker.composition[0]?.kind ?? first.kind
  const kindSummary = findingSummary(marker.findings, t)
  const timeSummary = count === 1 ? time(first.timestamp) : `${time(marker.start)}–${time(marker.start + FINDING_INTERVAL_US)}`
  const label = `${kindSummary} · ${timeSummary}`
  return <button
    aria-label={label}
    title={label}
    className={`marker-button pointer-events-auto absolute top-1/2 z-[2] flex h-[18px] -translate-y-1/2 cursor-pointer items-center justify-center border-0 bg-transparent p-0 hover:bg-s3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-cursor${count === 1 ? ` marker-${displayKind}` : " marker-aggregate"}`}
    data-marker-composition={marker.composition.map(({ count, kind }) => `${kind}:${count}`).join(" ")}
    data-marker-count={count}
    data-marker-locator-count={marker.findings.length}
    data-marker-kinds={marker.composition.map(({ kind }) => kind).join(" ")}
    onClick={activate}
    onKeyDown={(event) => {
      event.stopPropagation()
      if (event.key === "Enter" || event.key === " ") activate(event)
    }}
    onPointerDown={(event) => event.stopPropagation()}
    style={{ left: `${shareOf(marker.start, start, stop) * 100}%`, width: `${100 * FINDING_INTERVAL_US / (stop - start)}%` }}
    type="button"
  >
    {count === 1
      ? <span className="absolute -translate-x-1/2" style={{ left: `clamp(8px, ${100 * (first.timestamp - marker.start) / FINDING_INTERVAL_US}%, 100% - 8px)` }}><FindingGlyph kind={displayKind} /></span>
      : <span aria-hidden="true" className="marker-cluster-badge">
        {marker.composition.map(({ count: kindCount, kind }) => <span key={kind} data-kind={kind} data-long={kindCount > 99 || undefined}>
          <FindingGlyph kind={kind} />
          <strong>{markerCount(kindCount)}</strong>
        </span>)}
      </span>}
  </button>
}

// Counts above 999 stop informing at marker size.
function markerCount(count: number): string {
  return count > 999 ? "999+" : String(count)
}

function series(rows: readonly DataRow[], field: string): readonly SeriesPoint[] {
  return preferredSeries(rows, [field])
}

function preferredSeries(rows: readonly DataRow[], fields: readonly string[]): readonly SeriesPoint[] {
  return buildMetricSamples(rows, (row) => {
    const field = fields.find((candidate) => Object.hasOwn(row.values, candidate))
    return field === undefined ? undefined : asNumber(value(row, field))
  })
}

export function healthTimelineSeries(rows: readonly DataRow[]): { readonly series: readonly TimelineSeries[]; readonly threshold?: number } {
  const candidates: readonly TimelineSeries[] = [
    { color: "cyan", field: "overall_health", points: series(rows, "overall_health") },
    { color: "amber", field: "os_health", points: series(rows, "os_health") },
    { color: "violet", field: "postgres_health", points: series(rows, "postgres_health") },
  ]
  const shown = candidates.filter((candidate) => candidate.points.some((point) => point.value !== null))
  return { series: shown, ...(shown.some((candidate) => candidate.field === "overall_health") ? { threshold: 50 } : {}) }
}

export function groupTimedMarkers<T extends { readonly timestamp: number }>(ordered: readonly T[], hour: number, end: number, pixelWidth: number, clusterWidth = MARKER_CLUSTER_PX): readonly (readonly T[])[] {
  const duration = Math.max(1, end - hour)
  const width = Math.max(1, pixelWidth)
  const stored: T[][] = []
  let active: T[] = []
  let anchor = 0
  for (const point of ordered) {
    const edge = Math.min(width / 2, clusterWidth / 2)
    const x = Math.max(edge, Math.min(width - edge, (point.timestamp - hour) / duration * width))
    if (active.length === 0 || x - anchor <= clusterWidth) {
      if (active.length === 0) anchor = x
      active.push(point)
    } else {
      stored.push(active)
      active = [point]
      anchor = x
    }
  }
  if (active.length !== 0) stored.push(active)
  return stored
}

export function groupFindings(findings: readonly Finding[]): readonly GroupedFinding[] {
  const buckets = new Map<number, Finding[]>()
  for (const finding of findings.slice().sort(findingOrder)) {
    const start = Math.floor(finding.timestamp / FINDING_INTERVAL_US) * FINDING_INTERVAL_US
    const bucket = buckets.get(start)
    if (bucket === undefined) buckets.set(start, [finding])
    else bucket.push(finding)
  }
  return Array.from(buckets, ([start, group]) => {
    const summary = summarizeFindings(group)
    const counts: Readonly<Record<Finding["kind"], number>> = {
      event: summary.event,
      known_bad: summary.knownBad,
      spike: summary.spike,
    }
    return {
      start,
      composition: FINDING_KINDS.flatMap((kind) => counts[kind] === 0 ? [] : [{ count: counts[kind], kind }]),
      findings: group,
    }
  })
}

const FINDING_KINDS = ["event", "known_bad", "spike"] as const satisfies readonly Finding["kind"][]

export function findingTrack(finding: Finding): string | null {
  if (finding.kind === "event") return null
  const field = fieldNameForLocator(finding)
  if (finding.logicalName === "health" && field === "overall_health") return "health"
  if (finding.logicalName === "os_meminfo" && field === "mem_available") return "memory"
  return null
}

export function findingShape(kind: Finding["kind"]): FindingShape {
  if (kind === "known_bad") return "diamond"
  if (kind === "spike") return "triangle"
  return "circle"
}

function FindingGlyph({ kind }: { readonly kind: Finding["kind"] }) {
  if (kind === "known_bad") return <svg aria-hidden="true" data-marker-shape="diamond" height="11" viewBox="0 0 12 12" width="11"><path d="M6 1 11 6 6 11 1 6Z" fill="var(--color-warn)" stroke="var(--color-warn)" /></svg>
  if (kind === "spike") return <svg aria-hidden="true" data-marker-shape="triangle" height="11" viewBox="0 0 12 12" width="12"><path d="M6 1 11 10.5H1Z" fill="none" stroke="var(--color-warn)" strokeWidth="1.5" /></svg>
  return <svg aria-hidden="true" data-marker-shape="circle" height="10" viewBox="0 0 12 12" width="10"><circle cx="6" cy="6" fill="var(--color-event)" r="4.5" stroke="var(--color-event-edge)" /></svg>
}

export function healthThreshold(field: string): number | null {
  return field === "overall_health" ? 50 : null
}

function shareOf(timestamp: number, hour: number, end: number): number {
  return Math.max(0, Math.min(1, (timestamp - hour) / (end - hour)))
}
