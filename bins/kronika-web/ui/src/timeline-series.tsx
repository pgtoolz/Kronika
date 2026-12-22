import type { DataRow, LanePoint } from "./api"
import { buildMetricSamples } from "./chart"
import { observationTimestamps } from "./cursor-timestamps"
import { LabelHelp, type Translate } from "./help"
import { orderedRecordedTimes } from "./keyboard"
import { asNumber, compact, humanBytes, humanCores, humanDuration, humanPercent, value, type Locale } from "./model"
import { sampleAtOrBefore, uncollectedStart } from "./series-chart"
import type { ChartDecoration, RecordedSeries } from "./uplot-chart"

export interface SeriesPoint {
  readonly segmentId: string
  readonly timestamp: number
  readonly value: number | null
  readonly device?: NonNullable<LanePoint["device"]>
}

export interface TimelineSeries {
  readonly color: "cyan" | "amber" | "violet"
  readonly field: string
  readonly points: readonly SeriesPoint[]
}

export interface TimelineLane {
  readonly key: string
  readonly series: readonly TimelineSeries[]
  readonly threshold?: number | undefined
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

export const PERCENT_LANES: ReadonlySet<string> = new Set(["health", "disk_busy", "host_disk", "cpu_busy", "cpu_stall", "memory", "io_stall", "cg_cpu_share", "cg_cpu_psi", "cg_memory", "cg_io_psi"])

function laneUnit(key: string, locale: Locale): string {
  if (PERCENT_LANES.has(key)) return "%"
  if (key === "oldest_xact" || key === "cg_memory_bytes") return ""
  if (key === "cg_cpu_cores") return locale === "ru" ? "ядра" : "cores"
  return locale === "ru" ? "количество" : "count"
}

export function toRecordedSeries(lane: TimelineLane, locale: Locale, t: Translate, focus: boolean): readonly RecordedSeries[] {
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

export function LaneLabel({ warning, label, help, fullReading, onSelect, primary, reading, sizer, t }: { readonly warning: boolean; readonly label: string; readonly help: string; readonly fullReading: string; readonly onSelect: () => void; readonly primary: boolean; readonly reading: string; readonly sizer: string; readonly t: Translate }) {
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

export function format(number: number, key: string, locale: Locale): string {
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

export function healthThreshold(field: string): number | null {
  return field === "overall_health" ? 50 : null
}

export function shareOf(timestamp: number, hour: number, end: number): number {
  return Math.max(0, Math.min(1, (timestamp - hour) / (end - hour)))
}
