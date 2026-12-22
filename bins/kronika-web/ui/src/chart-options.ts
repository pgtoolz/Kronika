import uPlot from "uplot"
import {
  axisTimeLabel,
  chartTimeRange,
  hourAxisSplits,
  MARKER_LANE_PX,
  nearestRecordedTimestamp,
  scaleKey,
  scaleRange,
  type ChartDecoration,
  type ChartFrame,
  type ChartScale,
  type ChartThreshold,
  type RecordedSeries,
} from "./chart-data"
import type { DisplayTimeFormatter } from "./display-time"
import { humanDurationAxis, type Locale } from "./model"

export const NO_DECORATIONS: readonly ChartDecoration[] = []

interface ChartTopologyPartition {
  readonly key: string
  readonly scale: ChartScale
  readonly seriesIndices: readonly number[]
}

interface ChartTopology {
  readonly partitions: readonly ChartTopologyPartition[]
  readonly seriesScaleKeys: readonly string[]
  readonly signature: string
}

export interface ChartRuntimeState {
  readonly decorations: readonly ChartDecoration[]
  readonly frame: ChartFrame
  readonly locale: Locale
  readonly navigationTimes: readonly number[]
  readonly series: readonly RecordedSeries[]
  readonly threshold: ChartThreshold | undefined
  readonly time: DisplayTimeFormatter
}

export function chartTopology(series: readonly RecordedSeries[], compact: boolean): ChartTopology {
  const grouped = new Map<string, number[]>()
  for (let index = 0; index < series.length; index += 1) {
    const line = series[index]!
    const key = scaleKey(line)
    const indices = grouped.get(key) ?? []
    indices.push(index)
    grouped.set(key, indices)
  }
  const seriesScaleKeys: string[] = Array(series.length)
  const partitions = [...grouped.values()].map((seriesIndices, index) => {
    const key = `y:${index}`
    for (const seriesIndex of seriesIndices) seriesScaleKeys[seriesIndex] = key
    return { key, scale: series[seriesIndices[0]!]!.scale, seriesIndices }
  })
  const signature = JSON.stringify({
    axes: partitions.map(({ seriesIndices }) => {
      const line = series[seriesIndices[0]!]!
      return [seriesIndices, !compact && line.unit !== "" && line.tickAxis === undefined]
    }),
    series: series.map(({ color, id, scale, tickAxis, pointsOnly }) => [id, color, scale, tickAxis ?? "", pointsOnly ?? false]),
  })
  return { partitions, seriesScaleKeys, signature }
}

export function chartPartitionRange(
  partition: ChartTopologyPartition,
  series: readonly RecordedSeries[],
  frame: ChartFrame,
): readonly [number, number] {
  const grouped = partition.seriesIndices.flatMap((seriesIndex) =>
    Array.from(frame.data[seriesIndex + 1] ?? []).filter((value): value is number => typeof value === "number"),
  )
  return scaleRange(partition.scale, grouped)
}

export function axisLabelWidth(context: Pick<CanvasRenderingContext2D, "font" | "measureText">, font: string, values: uPlot.Axis.StaticValues | null): number {
  const previousFont = context.font
  context.font = font
  let width = 0
  for (const value of values ?? []) {
    if (value !== null) width = Math.max(width, context.measureText(String(value)).width)
  }
  context.font = previousFont
  return Math.ceil(width)
}

export function thresholdLabelBaseline(boundary: number, top: number): number {
  return Math.max(top + 12, boundary - 4)
}

export function chartOptions(
  topology: ChartTopology,
  runtime: { readonly current: ChartRuntimeState },
  hour: number,
  end: number,
  x0: number,
  x1: number,
  selected: { readonly current: number | null },
  width: number,
  height: number,
  compact: boolean,
  sharedCursor: boolean,
  markerLane: boolean,
  seriesWidth: number | undefined,
  axisFontSize: number | undefined,
  grid: boolean,
  onHover: (chart: uPlot) => void,
  onGeometry: (chart: uPlot) => void,
): uPlot.Options {
  const { frame, series } = runtime.current
  // The x-axis space callback captures the live plot width before uPlot asks for splits.
  let plotDim = width
  // uPlot hands `splits` the spacing it found (foundSpace), not the minimum asked of `space`;
  // the hour grid thins against this constant instead.
  const minSpace = compact ? 62 : 84
  const styles = getComputedStyle(document.documentElement)
  const color = (name: string) => styles.getPropertyValue(name).trim()
  const mono = styles.getPropertyValue("--font-mono").trim() || "ui-monospace, monospace"
  const axisFont = `${axisFontSize ?? (compact ? 10 : 11)}px ${mono}`
  const scales = Object.fromEntries(topology.partitions.map((partition) => {
    const [min, max] = chartPartitionRange(partition, series, frame)
    const { key } = partition
    return [key, { auto: false, range: [min, max] }]
  }))
  const decorate = (chart: uPlot) => {
    const { decorations, series, threshold } = runtime.current
    const context = chart.ctx
    context.save()
    if (threshold !== undefined) {
      const seriesIndex = series.findIndex(({ id }) => id === threshold.seriesId)
      const scale = seriesIndex < 0 ? undefined : topology.seriesScaleKeys[seriesIndex]
      if (scale !== undefined) {
        const boundary = chart.valToPos(threshold.below, scale, true)
        const zero = chart.valToPos(0, scale, true)
        context.fillStyle = color("--color-chart-threshold")
        context.fillRect(chart.bbox.left, Math.min(boundary, zero), chart.bbox.width, Math.abs(zero - boundary))
        if (grid && !compact) {
          const label = series[seriesIndex]?.value(threshold.below, runtime.current.locale) ?? String(threshold.below)
          context.save()
          context.beginPath()
          context.rect(chart.bbox.left, chart.bbox.top, chart.bbox.width, chart.bbox.height)
          context.clip()
          context.strokeStyle = color("--color-acc2")
          context.lineWidth = uPlot.pxRatio
          context.setLineDash([4 * uPlot.pxRatio, 3 * uPlot.pxRatio])
          context.beginPath()
          context.moveTo(chart.bbox.left, boundary)
          context.lineTo(chart.bbox.left + chart.bbox.width, boundary)
          context.stroke()
          context.setLineDash([])
          context.font = axisFont
          context.fillStyle = color("--color-acc2")
          context.textAlign = "right"
          context.textBaseline = "bottom"
          context.fillText(label, chart.bbox.left + chart.bbox.width - 6, thresholdLabelBaseline(boundary, chart.bbox.top))
          context.restore()
        }

      }
    }
    for (const decoration of decorations) {
      const from = chart.valToPos(Math.max(hour, decoration.from), "x", true)
      const to = chart.valToPos(Math.min(end, decoration.to), "x", true)
      context.fillStyle = color(decoration.tone === "future" ? "--color-chart-future" : decoration.tone === "selection" ? "--color-chart-selection" : "--color-chart-unavailable")
      context.fillRect(Math.min(from, to), chart.bbox.top, Math.abs(to - from), chart.bbox.height)
      if (decoration.tone === "selection") {
        // The exported interval is a selection on the plot: its edges are drawn
        // so a short range stays visible beside the cursor.
        context.fillStyle = color("--color-accent")
        context.fillRect(Math.min(from, to), chart.bbox.top, uPlot.pxRatio, chart.bbox.height)
        context.fillRect(Math.max(from, to) - uPlot.pxRatio, chart.bbox.top, uPlot.pxRatio, chart.bbox.height)
      }
    }
    context.restore()
  }
  const drawSelection = (chart: uPlot) => {
    const { frame, series } = runtime.current
    const context = chart.ctx
    const selectedTimestamp = selected.current
    context.save()
    if (selectedTimestamp !== null) {
      const x = chart.valToPos(selectedTimestamp, "x", true)
      context.strokeStyle = color(sharedCursor ? "--color-pin" : "--color-cursor")
      if (!sharedCursor) context.setLineDash([3 * uPlot.pxRatio, 3 * uPlot.pxRatio])
      context.beginPath()
      context.moveTo(x, chart.bbox.top)
      context.lineTo(x, chart.bbox.top + chart.bbox.height)
      context.stroke()
      const dataIndex = frame.timestamps.indexOf(selectedTimestamp)
      if (dataIndex >= 0) {
        context.setLineDash([])
        for (let ordinal = 0; ordinal < series.length; ordinal += 1) {
          const number = frame.data[ordinal + 1]?.[dataIndex]
          if (typeof number !== "number") continue
          const y = chart.valToPos(number, topology.seriesScaleKeys[ordinal]!, true)
          context.fillStyle = color(chartColor(series[ordinal]!.color))
          context.beginPath()
          context.arc(x, y, 3.5 * uPlot.pxRatio, 0, Math.PI * 2)
          context.fill()
          if (sharedCursor) {
            context.lineWidth = 1.5 * uPlot.pxRatio
            context.stroke()
          }
        }
      }
    }
    context.restore()
  }
  const singleSeries = series.length === 1
  const areaFill = (chart: uPlot, base: string) => {
    // Alpha suffixes only compose with 6-digit hex tokens; anything else
    // draws the plain colour instead of a broken gradient.
    if (!/^#[0-9a-fA-F]{6}$/.test(base)) return base
    const gradient = chart.ctx.createLinearGradient(0, chart.bbox.top, 0, chart.bbox.top + chart.bbox.height)
    gradient.addColorStop(0, `${base}2b`)
    gradient.addColorStop(1, `${base}00`)
    return gradient
  }
  return {
    width,
    height,
    ms: 1,
    pxAlign: true,
    legend: { show: false },
    ...(markerLane ? { padding: [MARKER_LANE_PX + 2, null, null, null] } : {}),
    // The range follows the live width: a chart created while hidden starts
    // at 1px and would otherwise keep that hour-squeezing range after resizes.
    scales: { x: { auto: false, range: (plot) => chartTimeRange(x0, x1, plot.width, compact ? 38 : 52, topology.partitions.length * (compact ? 46 : 70)), time: false }, ...scales },
    axes: [
      { scale: "x", side: 2, size: compact ? 18 : 30, gap: compact ? 2 : 4, ticks: { size: compact ? 4 : 6, stroke: color("--color-line3") }, font: axisFont, space: (_chart, _axis, _scale, _increment, fullDim) => { plotDim = fullDim; return minSpace }, splits: (_chart, _axis, min, max, _incr, _space) => hourAxisSplits(hour, min, Math.min(max, x1), minSpace, plotDim * 3_600_000_000 / Math.max(1, max - min)), stroke: color("--color-fg3"), grid: { show: false }, values: (_chart, splits) => splits.map((timestamp) => timestamp > x1 ? "" : axisTimeLabel(timestamp, runtime.current.time)) },
      ...topology.partitions.map(({ key, seriesIndices }, axisIndex) => {
        const initialLine = series[seriesIndices[0]!]!
        return { ...(!compact && initialLine.unit !== "" && initialLine.tickAxis === undefined ? { label: () => runtime.current.series[seriesIndices[0]!]?.unit ?? "" } : {}), font: axisFont, gap: compact ? 2 : 4, ticks: { size: compact ? 4 : 6, stroke: color("--color-line3") }, scale: key, side: axisIndex % 2 === 0 ? 3 : 1, size: initialLine.tickAxis === "aligned" ? 92 : (chart: uPlot, values: uPlot.Axis.StaticValues | null) => Math.max(compact ? 46 : 70, axisLabelWidth(chart.ctx, axisFont, values) + (compact ? 4 : 6) + 2 * (compact ? 2 : 4)), stroke: color("--color-fg3"), grid: grid ? { show: true, stroke: color("--color-line-strong"), width: 1, dash: [3, 3] } : { stroke: axisIndex === 0 ? color("--color-line") : "transparent" }, values: (_chart: uPlot, splits: number[]) => {
          const { locale, series: latestSeries } = runtime.current
          const line = latestSeries[seriesIndices[0]!]!
          const unit = line.unit
          // Duration axes read in one unit chosen from the range top.
          if (line.tickAxis === "duration") {
            const peak = Math.max(0, ...splits)
            return splits.map((value) => `${humanDurationAxis(value, peak, locale)}${unit}`)
          }
          return splits.map((value) => (line.tick ?? line.value)(value, locale))
        } }
      }),
    ],
    cursor: {
      show: !sharedCursor,
      dataIdx: (_chart, _seriesIndex, closestIndex) => closestIndex,
      drag: { setScale: false, x: false, y: false },
      move: (chart, left, top) => {
        const { frame } = runtime.current
        if (left < 0 || frame.timestamps.length === 0) return [left, top]
        const timestamp = nearestRecordedTimestamp(frame.timestamps, chart.posToVal(left, "x"))
        return timestamp === null ? [left, top] : [chart.valToPos(timestamp, "x"), top]
      },
      points: { show: !sharedCursor, size: 6 },
      y: false,
    },
    hooks: { draw: [drawSelection], drawClear: [decorate], ready: [onGeometry], setCursor: [onHover], setSize: [onGeometry] },
    series: [
      { label: "time" },
      ...series.map((line, index) => ({
        label: line.label,
        scale: topology.seriesScaleKeys[index]!,
        stroke: color(chartColor(line.color)),
        width: line.pointsOnly === true ? 0 : seriesWidth ?? (compact ? 1.5 : 2),
        ...(singleSeries && line.pointsOnly !== true ? { fill: (chart: uPlot) => areaFill(chart, color(chartColor(line.color))) } : {}),
        // Only the combined health track has the known short evaluation lag. Never bridge missing resource samples.
        ...(line.id === "overall_health" ? { spanGaps: (_line: uPlot.Series, from: number, to: number) => (runtime.current.frame.timestamps[to] ?? 0) - (runtime.current.frame.timestamps[from] ?? 0) <= 40_000_000 } : {}),
        points: { ...(line.pointsOnly === true ? {} : { filter: () => [...(runtime.current.frame.isolated.get(index + 1) ?? [])] }), show: true, size: 5 },
      }) as unknown as uPlot.Series),
    ],
  }
}

export function chartColor(tone: RecordedSeries["color"]): string {
  if (tone === "cyan") return "--color-series-1"
  if (tone === "amber") return "--color-series-2"
  if (tone === "violet") return "--color-series-4"
  if (tone === "green") return "--color-series-3"
  if (tone === "red") return "--color-series-5"
  if (tone === "blue") return "--color-series-6"
  if (tone === "rose") return "--color-series-7"
  return "--color-fg3"
}
