import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import uPlot from "uplot"
import type { SnapshotDirection } from "./api"
import {
  alignRecordedSeries,
  chartNavigationTimestamps,
  chartStatsRows,
  chartSummary,
  effectiveIsolation,
  exactReadings,
  MARKER_LANE_PX,
  navigationSampleText,
  nearestRecordedTimestamp,
  type ChartDecoration,
  type ChartThreshold,
  type ChartVariant,
  type RecordedSeries,
  type SeriesIsolation,
} from "./chart-data"
import { chartColor, chartOptions, chartPartitionRange, chartTopology, NO_DECORATIONS, type ChartRuntimeState } from "./chart-options"
import { useDisplayTime } from "./display-time-context"
import { LabelHelp, type Translate } from "./help"
import type { Locale } from "./model"
export {
  type ChartScale,
  type RecordedPoint,
  type RecordedSeries,
  type ChartFrame,
  type ScalePartition,
  type ChartDecoration,
  type ChartThreshold,
  type ChartVariant,
  MARKER_LANE_PX,
  type SeriesIsolation,
  type SeriesStats,
  seriesStats,
  type ChartStatsRow,
  chartStatsRows,
  effectiveIsolation,
  alignRecordedSeries,
  chartNavigationTimestamps,
  isolatedSampleIndices,
  exactReadings,
  scaleRange,
  chartTimeRange,
  hourAxisSplits,
  nearestRecordedTimestamp,
  scalePartitions,
  axisTimeLabel,
  compactChartTime,
  chartSecondsUseful,
  chartSummary,
  sampleText,
  navigationSampleText,
} from "./chart-data"
export { axisLabelWidth, thresholdLabelBaseline, chartOptions } from "./chart-options"

export function UPlotChart({
  cursor,
  hour,
  isolate,
  locale,
  onCursor,
  onPreview,
  onStep,
  reading,
  series,
  className,
  decorations = NO_DECORATIONS,
  markerLayer,
  navigationTimestamps,
  window: axisWindow,
  onPlotWidth,
  stats = false,
  status,
  testId,
  threshold,
  t,
  variant = "default",
  seriesWidth,
  axisFontSize,
  grid = false,

}: {
  readonly className?: string | undefined
  readonly cursor?: number | undefined
  readonly decorations?: readonly ChartDecoration[] | undefined
  readonly hour: number
  readonly isolate?: SeriesIsolation | undefined
  readonly locale: Locale
  readonly markerLayer?: ReactNode | undefined
  readonly navigationTimestamps?: readonly number[] | undefined
  readonly window?: readonly [number, number] | undefined
  readonly onCursor?: ((timestamp: number) => void) | undefined
  readonly onPreview?: ((timestamp: number | null) => void) | undefined
  readonly onStep?: ((direction: SnapshotDirection) => void) | undefined
  readonly onPlotWidth?: ((width: number) => void) | undefined
  readonly reading?: string | undefined
  readonly series: readonly RecordedSeries[]
  readonly stats?: boolean | undefined
  readonly status?: ReactNode | undefined
  readonly testId?: string | undefined
  readonly threshold?: ChartThreshold | undefined
  readonly t: Translate
  readonly variant?: ChartVariant | undefined
  readonly seriesWidth?: number | undefined
  readonly axisFontSize?: number | undefined
  readonly grid?: boolean | undefined

}) {
  const time = useDisplayTime()
  const titleId = useId()
  const summaryId = useId()
  const shell = useRef<HTMLElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const plot = useRef<uPlot | null>(null)
  const onCursorRef = useRef(onCursor)
  const onPreviewRef = useRef(onPreview)
  const onPlotWidthRef = useRef(onPlotWidth)
  const selectedRef = useRef<number | null>(null)
  const [hovered, setHovered] = useState<number | null>(null)
  const [keyboardIndex, setKeyboardIndex] = useState(0)
  const end = hour + 3_600_000_000
  // A partly recorded hour may open on its recorded window; the hour stays the container.
  const [x0, x1] = axisWindow ?? [hour, end]
  const [isolatedChoice, setIsolatedChoice] = useState<string | null | undefined>(undefined)
  const isolatedId = isolate === undefined
    ? null
    : effectiveIsolation(series.map(({ id }) => id), isolatedChoice, isolate.anchor)
  // A stable identity: filtering per render would rebuild the whole uPlot
  // instance on every cursor step while a series is isolated.
  const drawnSeries = useMemo(() => isolatedId === null ? series : series.filter(({ id }) => id === isolatedId), [isolatedId, series])
  const visibleSeries = useMemo(() => drawnSeries.map((line) => ({
    ...line,
    points: line.points.filter(({ timestamp }) => timestamp >= hour && timestamp < end),
  })), [drawnSeries, end, hour])
  const frame = useMemo(() => alignRecordedSeries(visibleSeries), [visibleSeries])
  const navigationTimes = useMemo(
    () => chartNavigationTimestamps(frame, navigationTimestamps, hour, end),
    [end, frame, hour, navigationTimestamps],
  )
  const compact = variant === "preview" && !grid
  const topologySignature = chartTopology(visibleSeries, compact).signature
  const topology = useMemo(() => chartTopology(visibleSeries, compact), [compact, topologySignature])
  const [themeRevision, setThemeRevision] = useState(0)
  // Bumped when a host without a box (hidden behind the chart panel) gets one.
  const [layoutRevision, setLayoutRevision] = useState(0)
  const exact = hovered === null ? null : exactReadings(frame, drawnSeries, hovered, locale, time)
  const selected = cursor === undefined || cursor < hour || cursor >= end ? null : cursor
  const keyboardTimestamp = onStep === undefined ? navigationTimes[keyboardIndex] ?? null : selected
  const runtime = useRef<ChartRuntimeState>({ decorations, frame, locale, navigationTimes, series: visibleSeries, threshold, time })
  const hoveredRef = useRef(hovered)
  onCursorRef.current = onCursor
  onPreviewRef.current = onPreview
  onPlotWidthRef.current = onPlotWidth
  selectedRef.current = selected
  hoveredRef.current = hovered
  runtime.current = { decorations, frame, locale, navigationTimes, series: visibleSeries, threshold, time }

  useLayoutEffect(() => {
    const element = host.current
    if (element === null || runtime.current.frame.timestamps.length === 0) return
    const initialBounds = element.getBoundingClientRect()
    if (initialBounds.width === 0) {
      // A chart built while hidden would size its time range to one pixel;
      // wait for the host to get a box instead.
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
        if (entries.some((entry) => entry.contentRect.width > 0)) setLayoutRevision((revision) => revision + 1)
      })
      observer?.observe(element)
      return () => observer?.disconnect()
    }
    const options = chartOptions(topology, runtime, hour, end, x0, x1, selectedRef, Math.max(1, Math.round(initialBounds.width)), Math.max(1, Math.round(initialBounds.height)), compact, variant !== "default", markerLayer !== undefined, seriesWidth, axisFontSize, grid, (chart) => {
      if (variant !== "default") return
      const index = chart.cursor.idx
      const timestamp = index === null || index === undefined ? null : runtime.current.frame.timestamps[index] ?? null
      setHovered(timestamp)
    }, (chart) => {
      const root = shell.current
      if (root === null) return
      const left = chart.over.offsetLeft
      const top = chart.over.offsetTop
      // The right-hand gutter for the last tick is outside the time domain.
      const width = variant === "preview" ? chart.valToPos(x1, "x") - chart.valToPos(x0, "x") : chart.over.offsetWidth
      if (!Number.isFinite(width) || width <= 0) return
      const tile = root.closest<HTMLElement>(".tile--chart, .comparison-plot")
      tile?.style.setProperty("--plot-left", `${element.offsetLeft + left}px`)
      tile?.style.setProperty("--plot-width", `${width}px`)
      const endReserve = Number.parseFloat(getComputedStyle(root).getPropertyValue("--chart-marker-end-reserve")) || 0
      root.style.setProperty("--chart-plot-left", `${element.offsetLeft + left}px`)
      root.style.setProperty("--chart-plot-top", `${element.offsetTop + top}px`)
      root.style.setProperty("--chart-plot-width", `${width}px`)
      onPlotWidthRef.current?.(Math.max(1, width - endReserve))
    })
    const chart = new uPlot(options, runtime.current.frame.data, element)
    plot.current = chart
    const canvas = chart.root.querySelector("canvas")
    canvas?.setAttribute("aria-hidden", "true")
    const pointerTimestamp = (clientX: number) => {
      const bounds = chart.over.getBoundingClientRect()
      return nearestRecordedTimestamp(runtime.current.navigationTimes, chart.posToVal(clientX - bounds.left, "x"))
    }
    let pointerFrame = 0
    let previewed: number | null = null
    const clearPreview = () => {
      cancelAnimationFrame(pointerFrame)
      pointerFrame = 0
      if (previewed === null) return
      previewed = null
      onPreviewRef.current?.(null)
    }
    const follow = (event: PointerEvent) => {
      if (event.pointerType === "touch") return
      const clientX = event.clientX
      cancelAnimationFrame(pointerFrame)
      pointerFrame = requestAnimationFrame(() => {
        pointerFrame = 0
        const timestamp = pointerTimestamp(clientX)
        if (timestamp === null || timestamp === previewed) return
        previewed = timestamp
        onPreviewRef.current?.(timestamp)
      })
    }
    const select = (event: PointerEvent) => {
      cancelAnimationFrame(pointerFrame)
      pointerFrame = 0
      const timestamp = pointerTimestamp(event.clientX)
      if (timestamp !== null) {
        onCursorRef.current?.(timestamp)
        if (previewed !== null) previewed = null
      } else clearPreview()
    }
    if (variant !== "default") {
      chart.over.addEventListener("pointermove", follow)
      chart.over.addEventListener("pointerleave", clearPreview)
      chart.over.addEventListener("pointercancel", clearPreview)
    }
    chart.over.addEventListener("pointerup", select)
    let resizeFrame = 0
    const resize = () => {
      cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(() => {
        const bounds = element.getBoundingClientRect()
        if (bounds.width === 0) return
        chart.setSize({ width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)) })
        chart.setScale("x", { min: x0, max: x1 })
      })
    }
    resize()
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize)
    observer?.observe(element)
    window.addEventListener("resize", resize)
    return () => {
      cancelAnimationFrame(resizeFrame)
      cancelAnimationFrame(pointerFrame)
      observer?.disconnect()
      window.removeEventListener("resize", resize)
      if (variant !== "default") chart.over.removeEventListener("pointermove", follow)
      if (variant !== "default") chart.over.removeEventListener("pointerleave", clearPreview)
      if (variant !== "default") chart.over.removeEventListener("pointercancel", clearPreview)
      chart.over.removeEventListener("pointerup", select)
      clearPreview()
      chart.destroy()
      plot.current = null
    }
  }, [compact, end, x0, x1, frame.timestamps.length === 0, hour, layoutRevision, markerLayer !== undefined, themeRevision, topology, variant])

  useLayoutEffect(() => {
    const chart = plot.current
    if (chart === null) return
    const latest = runtime.current
    chart.batch(() => {
      chart.setData(latest.frame.data, false)
      for (const partition of topology.partitions) {
        const [min, max] = chartPartitionRange(partition, latest.series, latest.frame)
        chart.setScale(partition.key, { min, max })
      }
      chart.redraw(true, true)
    })
    const hoverTimestamp = hoveredRef.current
    if (hoverTimestamp === null) return
    if (!latest.frame.timestamps.includes(hoverTimestamp)) {
      hoveredRef.current = null
      setHovered(null)
      return
    }
    chart.setCursor({ left: chart.valToPos(hoverTimestamp, "x"), top: chart.cursor.top ?? 0 }, false)
    setHovered((current) => current === hoverTimestamp ? current : hoverTimestamp)
  }, [decorations, frame, locale, navigationTimes, threshold, time, topology, visibleSeries])

  useEffect(() => {
    const observer = new MutationObserver(() => setThemeRevision((revision) => revision + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    plot.current?.redraw()
  }, [selected])

  useEffect(() => {
    if (selected === null) return
    const nearest = nearestRecordedTimestamp(navigationTimes, selected)
    const index = nearest === null ? -1 : navigationTimes.indexOf(nearest)
    if (index >= 0) setKeyboardIndex((current) => current === index ? current : index)
  }, [navigationTimes, selected])

  useEffect(() => {
    setKeyboardIndex((index) => Math.min(index, Math.max(0, navigationTimes.length - 1)))
  }, [navigationTimes.length])

  const summary = chartSummary(visibleSeries, frame, hour, end, locale, time)
  const isolatable = isolate !== undefined && series.length > 1
  const statsRows = useMemo(() => stats ? chartStatsRows(visibleSeries, frame) : [], [frame, stats, visibleSeries])
  return <figure
    className={`uplot-figure launch-timeline relative m-0 flex min-w-0 max-w-full flex-col overflow-hidden ${variant === "preview" ? "h-[94px] min-h-[94px] basis-[94px] px-1 pb-0.5 pt-0.5" : variant === "inspector" ? "h-[300px] min-h-[300px] p-2" : stats ? "h-[244px]" : "h-[200px]"} [.pg-table-shell_.pg-detail_&]:h-[200px] [.pg-table-shell_.pg-detail_&]:max-h-[200px] [.pg-table-shell_.pg-detail_&]:flex-none${className === undefined ? "" : ` ${className}`}${isolatable ? " uplot-isolatable" : ""}`}
    data-hovered-timestamp={hovered ?? undefined}
    data-testid={testId}
    data-navigation-count={navigationTimes.length}
    data-selected-timestamp={selected ?? undefined}
    ref={shell}
  >
    {variant !== "preview" && <figcaption className="mb-[5px] grid min-h-[24px] flex-none grid-cols-[minmax(0,1fr)_auto] items-center gap-2 font-sans text-xs font-medium text-fg3 [.uplot-isolatable_&]:gap-y-1 max-[520px]:px-1" id={titleId}>
      <span className={`chart-series-labels flex min-w-0 flex-auto items-center gap-1.5 [&::-webkit-scrollbar]:hidden ${isolatable ? "flex-wrap gap-y-1 overflow-visible whitespace-normal" : "overflow-x-auto whitespace-nowrap [scrollbar-width:none]"}`}>{isolatable && <button
        aria-pressed={isolatedId === null}
        className="series-pick min-h-5 cursor-pointer rounded-[var(--radius-xs)] border border-line3 bg-s2 px-1.5 py-px text-xs text-fg2 transition-colors hover:bg-s3 aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-fg"
        data-testid={testId === undefined ? undefined : `${testId}-all`}
        onClick={() => setIsolatedChoice(null)}
        type="button"
      ><span aria-hidden="true" className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-fg4" />{t("chart.series.all")}</button>}{series.map((line) => isolatable
        ? <span className="inline-flex min-w-0 items-center gap-0.5" key={line.id}><button
          aria-pressed={isolatedId === line.id}
          className="series-pick min-h-5 cursor-pointer rounded-[var(--radius-xs)] border border-line3 bg-s2 px-1.5 py-px text-xs text-fg2 transition-colors hover:bg-s3 aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-fg"
          data-testid={testId === undefined ? undefined : `${testId}-series-${line.id}`}
          onClick={() => setIsolatedChoice(isolatedId === line.id ? null : line.id)}
          type="button"
        ><span aria-hidden="true" className="mr-1 inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: `var(${chartColor(line.color)})` }} />{line.label}</button><LabelHelp helpKey={line.helpKey} iconOnly labelKey={line.labelKey} t={t} /></span>
        : <span className="inline-flex min-w-0 items-center gap-1" key={line.id}><span aria-hidden="true" className="h-1.5 w-1.5 flex-none rounded-full" style={{ backgroundColor: `var(${chartColor(line.color)})` }} /><LabelHelp helpKey={line.helpKey} labelKey={line.labelKey} t={t} /></span>)}</span>
      {reading !== undefined && <strong className={`chart-current col-start-2 min-w-0 flex-none overflow-hidden text-ellipsis whitespace-nowrap font-mono font-normal tabular-nums text-fg2 ${isolatable ? "ml-auto max-w-none" : ""}`}>{reading}</strong>}
    </figcaption>}
    <p className="chart-summary absolute m-0 h-px w-px overflow-hidden whitespace-nowrap [clip-path:inset(50%)]" id={summaryId}>{summary}</p>
    <div aria-describedby={summaryId} aria-label={drawnSeries.map(({ label, unit }) => `${label}${unit === "" ? "" : `, ${unit}`}`).join("; ")} className="uplot-host h-[180px] w-full min-w-0 max-w-full min-h-0 flex-auto overflow-hidden [&>.uplot]:h-full [&>.uplot]:!w-full [&_.u-wrap]:max-w-full [.timeline-chart_&]:h-auto [.timeline-chart_&]:min-h-0" ref={host} role="img" />
    {stats && <div className="mt-1 min-h-[46px] flex-none overflow-hidden border-t border-line2 pt-1 font-mono text-sm tabular-nums text-fg3" data-testid="chart-stats">
      {statsRows.length !== 0 && <div className={`grid min-w-0 gap-x-2 px-1 text-right [&>*:first-child]:text-left ${variant === "inspector" ? "grid-cols-[minmax(82px,1.35fr)_repeat(3,minmax(48px,1fr))] gap-x-1" : "grid-cols-[minmax(90px,1.6fr)_repeat(6,minmax(48px,1fr))] max-[760px]:grid-cols-[minmax(82px,1.35fr)_repeat(3,minmax(48px,1fr))] max-[760px]:gap-x-1"}`}>
        <span aria-hidden="true" /><span>{t("chart.stats.last")}</span><span className={variant === "inspector" ? "hidden" : "max-[760px]:hidden"}>{t("chart.stats.min")}</span><span>{t("chart.stats.max")}</span><span className={variant === "inspector" ? "hidden" : "max-[760px]:hidden"}>{t("chart.stats.p50")}</span><span className={variant === "inspector" ? "hidden" : "max-[760px]:hidden"}>{t("chart.stats.p90")}</span><span>{t("chart.stats.p99")}</span>
        {statsRows.map(({ line, stats: measured }) => <div className="contents" key={line.id}>
          <strong className="overflow-hidden text-ellipsis whitespace-nowrap text-left font-sans font-medium text-fg2"><span aria-hidden="true" className="mr-1 inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: `var(${chartColor(line.color)})` }} />{line.label}</strong>
          <span className="overflow-hidden text-ellipsis whitespace-nowrap text-fg2">{line.value(measured.last, locale)}</span><span className={variant === "inspector" ? "hidden" : "max-[760px]:hidden"}>{line.value(measured.min, locale)}</span><span className="overflow-hidden text-ellipsis whitespace-nowrap">{line.value(measured.max, locale)}</span><span className={variant === "inspector" ? "hidden" : "max-[760px]:hidden"}>{line.value(measured.p50, locale)}</span><span className={variant === "inspector" ? "hidden" : "max-[760px]:hidden"}>{line.value(measured.p90, locale)}</span><span className="overflow-hidden text-ellipsis whitespace-nowrap">{line.value(measured.p99, locale)}</span>
        </div>)}
      </div>}
    </div>}
    {status !== undefined && <div className="uplot-status pointer-events-none absolute bottom-7 right-0 z-[8] flex items-center justify-center left-[var(--chart-plot-left,0)] top-[var(--chart-plot-top,26px)] [&_[data-testid=series-status]]:min-h-0 [&_[data-testid=series-status]]:border [&_[data-testid=series-status]]:border-line2 [&_[data-testid=series-status]]:bg-s2 [&_[data-testid=series-status]]:px-[9px] [&_[data-testid=series-status]]:py-[3px]">{status}</div>}
    {markerLayer !== undefined && <div className="pointer-events-none absolute z-[7] left-[var(--chart-plot-left,62px)] w-[max(1px,calc(var(--chart-plot-width,calc(100%_-_70px))_-_var(--chart-marker-end-reserve,0px)))]" data-testid="chart-marker-track" style={{ height: MARKER_LANE_PX - 2, top: `max(0px, calc(var(--chart-plot-top, 44px) - ${MARKER_LANE_PX}px))` }}>{markerLayer}</div>}
    {/* The 94px preview cannot host a stacked readout: there it collapses to
        one wrapping line pinned inside the figure instead of spilling over
        the controls below. */}
    {exact !== null && variant === "default" && <div aria-hidden="true" className="chart-tooltip pointer-events-none absolute right-2 z-[9] grid max-w-[min(340px,calc(100%_-_16px))] gap-[3px] rounded-[var(--radius-md)] border border-line3 bg-s2/95 px-2 py-1.5 font-sans text-xs shadow-[var(--shadow-pop)] top-[calc(var(--chart-plot-top,26px)+6px)] [&_span]:flex [&_span]:justify-between [&_span]:gap-3 [&_strong]:font-mono [&_strong]:font-normal [&_strong]:tabular-nums [&_strong]:text-fg [&_time]:flex [&_time]:justify-between [&_time]:gap-2 [&_time_strong]:font-sans [&_time_strong]:font-medium" data-testid="chart-hover-readout">
        {exact.values.map(({ label, output, unit }) => <span key={label}>{label}{unit === "" ? "" : ` (${unit})`}<strong>{output}</strong></span>)}
      </div>}
    <input
      aria-label={locale === "ru" ? "Запись графика" : "Chart sample"}
      aria-valuetext={keyboardTimestamp === null ? undefined : navigationSampleText(series, frame, navigationTimes, keyboardTimestamp, locale, time)}
      className="chart-navigator absolute m-0 h-px w-px overflow-hidden whitespace-nowrap [clip-path:inset(50%)] focus:left-2 focus:z-[9] focus:h-7 focus:w-[min(320px,calc(100%-16px))] focus:[clip-path:none]"
      data-recorded-timestamp={keyboardTimestamp ?? undefined}
      disabled={onStep === undefined && navigationTimes.length === 0}
      onKeyDown={(event) => {
        if (onStep === undefined || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
          || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        event.preventDefault()
        event.stopPropagation()
        onPreview?.(null)
        onStep(event.key === "ArrowRight" ? "next" : "previous")
      }}
      max={Math.max(0, navigationTimes.length - 1)}
      min="0"
      onChange={(event) => {
        const index = Number(event.currentTarget.value)
        if (onStep !== undefined) {
          if (index !== keyboardIndex) onStep(index > keyboardIndex ? "next" : "previous")
          return
        }
        const timestamp = navigationTimes[index]
        setKeyboardIndex(index)
        if (timestamp !== undefined) {
          setHovered(timestamp)
          if (timestamp !== selectedRef.current) onCursorRef.current?.(timestamp)
        }
      }}
      type="range"
      value={keyboardIndex}
    />
  </figure>
}
