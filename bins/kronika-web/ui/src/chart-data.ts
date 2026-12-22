import type { AlignedData } from "uplot"
import type { DiskIdentity } from "./api"
import type { DisplayTimeFormatter } from "./display-time"
import { orderedRecordedTimes } from "./keyboard"
import type { Locale } from "./model"
import { niceCeiling } from "./spark"

export type ChartScale = "focus" | "percent" | "nonnegative" | "signed"

export interface RecordedPoint {
  readonly device?: DiskIdentity
  readonly segmentId: string
  readonly timestamp: number
  readonly value: number | null
}

export interface RecordedSeries {
  readonly pointsOnly?: boolean
  readonly color: "cyan" | "amber" | "violet" | "green" | "red" | "gray" | "blue" | "rose"
  readonly id: string
  readonly helpKey: string
  readonly label: string
  readonly labelKey: string
  readonly points: readonly RecordedPoint[]
  readonly scale: ChartScale
  readonly tick?: ((number: number, locale: Locale) => string) | undefined
  readonly tickAxis?: "duration" | "aligned" | undefined
  readonly unit: string
  readonly value: (number: number, locale: Locale) => string
}

export interface ChartFrame {
  readonly data: AlignedData
  readonly isolated: ReadonlyMap<number, readonly number[]>
  readonly timestamps: readonly number[]
}

export interface ScalePartition {
  readonly key: string
  readonly label: string
  readonly scale: ChartScale
  readonly seriesIds: readonly string[]
  readonly unit: string
}

export interface ChartDecoration {
  readonly from: number
  readonly to: number
  readonly tone: "future" | "selection" | "unavailable"
}

export interface ChartThreshold {
  readonly below: number
  readonly seriesId: string
}

export type ChartVariant = "default" | "preview" | "inspector"

// Finding markers get their own horizontal lane above the plot, so they never
// occlude the drawn lines. The lane exists only when a marker layer is passed.
export const MARKER_LANE_PX = 20

// Many series on one chart read as spaghetti: the legend becomes the picker,
// one series at a time, with "All" returning the composition.
export interface SeriesIsolation {
  readonly anchor?: string | undefined
}

export interface SeriesStats {
  readonly last: number
  readonly max: number
  readonly min: number
  readonly p50: number
  readonly p90: number
  readonly p99: number
}

// Statistics of the drawn samples, nearest-rank: the chart claims nothing the
// pixels do not show. `last` is the latest sample in time order.
export function seriesStats(values: readonly number[]): SeriesStats | null {
  const finite = values.filter((value) => Number.isFinite(value))
  if (finite.length === 0) return null
  const sorted = [...finite].sort((left, right) => left - right)
  const pick = (quantile: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1))]!
  return { last: finite.at(-1)!, max: sorted.at(-1)!, min: sorted[0]!, p50: pick(0.5), p90: pick(0.9), p99: pick(0.99) }
}

export interface ChartStatsRow {
  readonly line: RecordedSeries
  readonly stats: SeriesStats
}

export function chartStatsRows(series: readonly RecordedSeries[], frame: ChartFrame): readonly ChartStatsRow[] {
  return series.flatMap((line, ordinal) => {
    const values = Array.from(frame.data[ordinal + 1] ?? []).filter((value): value is number => typeof value === "number")
    const measured = seriesStats(values)
    return measured === null ? [] : [{ line, stats: measured }]
  })
}

const ISOLATE_ABOVE = 4

// The operator's explicit choice wins; untouched state auto-isolates a crowded
// chart onto its anchor series (or the first) and leaves small charts whole.
export function effectiveIsolation(
  seriesIds: readonly string[],
  choice: string | null | undefined,
  anchor: string | undefined,
): string | null {
  if (seriesIds.length <= 1) return null
  if (choice !== undefined && choice !== null && seriesIds.includes(choice)) return choice
  if (choice === null) return null
  if (seriesIds.length > ISOLATE_ABOVE) return anchor !== undefined && seriesIds.includes(anchor) ? anchor : seriesIds[0]!
  return null
}

export function alignRecordedSeries(series: readonly RecordedSeries[]): ChartFrame {
  const allTimestamps = series.flatMap((line) => line.points.map((point) => point.timestamp))
  const invalid = allTimestamps.find((timestamp) => !Number.isSafeInteger(timestamp))
  if (invalid !== undefined) throw new Error(`invalid chart timestamp ${invalid}`)
  const timestamps = [...new Set(allTimestamps)]
    .sort((left, right) => left - right)
  const positions = new Map(timestamps.map((timestamp, index) => [timestamp, index]))
  const isolated = new Map<number, readonly number[]>()
  const columns = series.map((line, seriesIndex) => {
    const column: (number | null | undefined)[] = Array(timestamps.length).fill(undefined)
    for (const point of line.points.slice().sort((left, right) => left.timestamp - right.timestamp || left.segmentId.localeCompare(right.segmentId))) {
      const index = positions.get(point.timestamp)
      if (index !== undefined) {
        const current = column[index]
        if (current !== undefined && !Object.is(current, point.value)) {
          // Adjacent segments overlap at their boundary. A new segment records
          // an explicit null there when a rate has no cross-restart baseline;
          // that discontinuity must win over the previous segment's endpoint.
          if (current === null || point.value === null) column[index] = null
          else throw new Error(`conflicting chart sample ${line.id}@${point.timestamp}`)
        } else column[index] = point.value
      }
    }
    isolated.set(seriesIndex + 1, isolatedSampleIndices(column))
    return column
  })
  return { data: [timestamps, ...columns] as AlignedData, isolated, timestamps }
}

export function chartNavigationTimestamps(
  frame: Pick<ChartFrame, "timestamps">,
  navigationTimestamps: readonly number[] | undefined,
  hour: number,
  end: number,
): readonly number[] {
  if (navigationTimestamps === undefined) return frame.timestamps
  return orderedRecordedTimes(navigationTimestamps.filter((timestamp) => timestamp >= hour && timestamp < end))
}

export function isolatedSampleIndices(values: readonly (number | null | undefined)[]): readonly number[] {
  const output: number[] = []
  for (let index = 0; index < values.length; index += 1) {
    if (typeof values[index] !== "number") continue
    let before = index - 1
    while (before >= 0 && values[before] === undefined) before -= 1
    let after = index + 1
    while (after < values.length && values[after] === undefined) after += 1
    if ((before < 0 || values[before] === null) && (after >= values.length || values[after] === null)) output.push(index)
  }
  return output
}

export function exactReadings(frame: ChartFrame, series: readonly RecordedSeries[], timestamp: number, locale: Locale, time: Pick<DisplayTimeFormatter, "axis" | "clock">) {
  const index = frame.timestamps.indexOf(timestamp)
  if (index < 0) return null
  return {
    time: compactChartTime(timestamp, time, chartSecondsUseful(frame.timestamps, time)),
    values: series.map((line, ordinal) => {
      const stored = frame.data[ordinal + 1]?.[index]
      const device = line.points.find((point) => point.timestamp === timestamp)?.device
      const label = device === undefined ? line.label : `${line.label} · ${device.name ?? ""} ${device.major}:${device.minor}`
      return { label, output: typeof stored === "number" ? line.value(stored, locale) : "—", unit: line.unit }
    }),
  }
}

export function scaleRange(scale: ChartScale, values: readonly number[]): readonly [number, number] {
  const finite = values.filter(Number.isFinite)
  // Percent axes share 0–100; a kernel reading above 100 lifts the ceiling instead of clipping.
  if (scale === "focus") {
    if (!finite.length) return [0, 100]
    const lo = Math.min(...finite)
    const hi = Math.max(...finite)
    const span = Math.max(hi - lo, 1)
    const base = 10 ** Math.floor(Math.log10(span / 4))
    const step = [1, 2, 5, 10].find((n) => n * base >= span / 4)! * base
    const lower = Math.floor((lo - span * .06) / step) * step
    const upper = Math.ceil((hi + span * .06) / step) * step
    const top = hi <= 100 ? Math.min(100, upper) : Math.min(upper, Math.ceil(hi / 10) * 10)
    return [lo >= 0 ? Math.max(0, lower) : lower, top]
  }
  if (scale === "percent") return [0, Math.ceil(Math.max(100, ...finite) / 10) * 10]
  if (scale === "nonnegative") return [0, niceCeiling(Math.max(0, ...finite))]
  if (finite.length === 0) return [-1, 1]
  const low = Math.min(...finite)
  const high = Math.max(...finite)
  if (low === high) {
    if (low === 0) return [-1, 1]
    return low < 0 ? [-niceCeiling(-low), 0] : [0, niceCeiling(high)]
  }
  return [low < 0 ? -niceCeiling(-low) : 0, high > 0 ? niceCeiling(high) : 0]
}

export function chartTimeRange(hour: number, end: number, width: number, gutter = 52, sideAxes = 70): [number, number] {
  const drawable = Math.max(1, width - sideAxes - gutter)
  return [hour, end + (end - hour) * gutter / drawable]
}

// S6d: uPlot's default splits round the first tick up to a multiple of the
// increment from epoch zero, which never lands on a wall-clock quarter hour.
// The hour axis splits on the 15-minute grid instead, thinned when narrow.
export function hourAxisSplits(hour: number, rangeMin: number, rangeMax: number, minSpace: number, pixelsPerHour: number): number[] {
  const hourUs = 3_600_000_000
  const minute = 60_000_000
  // The finest step that keeps labels apart and at most eight of them; a fitted
  // window (a partly recorded hour) gets minute-level ticks, a full hour quarters or less.
  const steps = [1, 2, 5, 10, 15, 20, 30, 60].map((minutes) => minutes * minute)
  let step = steps.at(-1)!
  for (const candidate of steps) {
    step = candidate
    if (pixelsPerHour * (candidate / hourUs) >= minSpace && (rangeMax - rangeMin) / candidate <= 8) break
  }
  const splits: number[] = []
  for (let tick = hour + Math.max(0, Math.ceil((rangeMin - hour) / step)) * step; tick <= rangeMax; tick += step) splits.push(tick)
  if (splits.at(-1) !== rangeMax && pixelsPerHour * ((rangeMax - (splits.at(-1) ?? rangeMin)) / hourUs) >= minSpace) splits.push(rangeMax)
  return splits
}

export function nearestRecordedTimestamp(timestamps: readonly number[], target: number): number | null {
  const first = timestamps[0]
  if (first === undefined) return null
  const last = timestamps.at(-1)!
  if (target <= first) return first
  if (target >= last) return last
  let low = 1
  let high = timestamps.length - 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (timestamps[middle]! < target) low = middle + 1
    else high = middle
  }
  const right = timestamps[low]!
  const left = timestamps[low - 1]!
  return target - left <= right - target ? left : right
}

export function scalePartitions(series: readonly RecordedSeries[]): readonly ScalePartition[] {
  const stored = new Map<string, RecordedSeries[]>()
  for (const line of series) {
    const key = scaleKey(line)
    const grouped = stored.get(key) ?? []
    grouped.push(line)
    stored.set(key, grouped)
  }
  return [...stored].map(([key, grouped]) => ({
    key,
    label: grouped.map(({ label }) => label).join(" / "),
    scale: grouped[0]!.scale,
    seriesIds: grouped.map(({ id }) => id),
    unit: grouped[0]!.unit,
  }))
}

export function axisTimeLabel(timestamp: number, time: Pick<DisplayTimeFormatter, "axis">): string {
  return compactTimePart(time.axis(timestamp))
}

export function compactChartTime(timestamp: number, time: Pick<DisplayTimeFormatter, "axis" | "clock">, seconds: boolean): string {
  return compactTimePart(seconds ? time.clock(timestamp) : time.axis(timestamp))
}

export function chartSecondsUseful(timestamps: readonly number[], time: Pick<DisplayTimeFormatter, "axis">): boolean {
  const minutes = new Set<string>()
  for (const timestamp of timestamps) {
    const minute = axisTimeLabel(timestamp, time)
    if (minutes.has(minute)) return true
    minutes.add(minute)
  }
  return false
}

export function scaleKey(line: RecordedSeries): string {
  return `y:${line.unit || line.id}:${line.scale}`
}

export function chartSummary(series: readonly RecordedSeries[], frame: ChartFrame, hour: number, end: number, locale: Locale, time: Pick<DisplayTimeFormatter, "hourRange">): string {
  const labels = series.map((line, ordinal) => {
    const column = frame.data[ordinal + 1] ?? []
    const values = column.filter((value): value is number => typeof value === "number")
    const nulls = column.filter((value) => value === null).length
    const range = values.length === 0 ? "—" : `${line.value(Math.min(...values), locale)}…${line.value(Math.max(...values), locale)}`
    return locale === "ru"
      ? `${line.label} (${line.unit || "без единицы"}): ${values.length} записей, ${nulls} явных пустых значений, минимум…максимум ${range}`
      : `${line.label} (${line.unit || "unitless"}): ${values.length} samples, ${nulls} explicit nulls, minimum…maximum ${range}`
  }).join("; ")
  return `${time.hourRange(hour).primary}. ${labels}.`
}

export function sampleText(series: readonly RecordedSeries[], frame: ChartFrame, timestamp: number, locale: Locale, time: Pick<DisplayTimeFormatter, "axis" | "clock">): string {
  const exact = exactReadings(frame, series, timestamp, locale, time)
  if (exact === null) return ""
  return `${exact.time}; ${exact.values.map(({ label, output, unit }) => `${label}${unit === "" ? "" : ` (${unit})`}: ${output}`).join("; ")}`
}

export function navigationSampleText(
  series: readonly RecordedSeries[],
  frame: ChartFrame,
  navigationTimestamps: readonly number[],
  timestamp: number,
  locale: Locale,
  time: Pick<DisplayTimeFormatter, "axis" | "clock">,
): string {
  return sampleText(series, frame, timestamp, locale, time)
    || compactChartTime(timestamp, time, chartSecondsUseful(navigationTimestamps, time))
}

function compactTimePart(output: string): string {
  return output.trim().split(/\s+/)[0] ?? output
}
