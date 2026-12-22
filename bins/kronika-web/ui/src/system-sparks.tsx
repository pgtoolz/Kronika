import { useMemo } from "react"
import { loadSeries, type HourData } from "./api"
import type { Translate } from "./help"
import { useHistoryRequest } from "./history-request"
import type { Locale } from "./model"
import { readingAt, type ChartPoint } from "./series-chart"
import { SparkCell } from "./spark-cell"
import type { MetricSpec } from "./system-catalog"
import { distinctTimes } from "./system-rows"
import { metricChartValue, metricHistoryPoints, metricHistoryRequest, metricRequestKey } from "./system-series"
import { Tile } from "./tile"
import type { UseResourceKey } from "./use-table"
import { highHostCpu } from "./value-tone"

// Host spark tiles: one row per metric of a resource group — label · now · min · max · mean · sparkline.
export const SPARK_GROUPS: readonly (readonly [MetricSpec["group"], UseResourceKey])[] = [["cpu", "cpu"], ["memory", "memory"], ["storage", "disk"], ["network", "network"]]

export function sparkStats(points: readonly ChartPoint[]): { readonly min: number; readonly max: number; readonly mean: number } | null {
  let min = Number.POSITIVE_INFINITY, max = Number.NEGATIVE_INFINITY, sum = 0, count = 0
  for (const point of points) {
    if (point.value === null) continue
    if (point.value < min) min = point.value
    if (point.value > max) max = point.value
    sum += point.value
    count += 1
  }
  return count === 0 ? null : { min, max, mean: sum / count }
}

function SparkRow({ cursor, data, historyRevision, hour, locale, metric, onSelect, t }: {
  readonly cursor: number
  readonly data: HourData
  readonly historyRevision: number
  readonly hour: number
  readonly locale: Locale
  readonly metric: { readonly points: readonly ChartPoint[]; readonly spec: MetricSpec }
  readonly onSelect: ((id: string) => void) | undefined
  readonly t: Translate
}) {
  const { spec } = metric
  const request = useMemo(() => metricHistoryRequest(spec), [spec])
  const requestKey = request === null ? null : metricRequestKey(hour, spec, request)
  // Snapshot-only metrics get their hour history; the group chart does the same when expanded.
  const needsHistory = request !== null && requestKey !== null && distinctTimes(metric.points) <= 1
  const history = useHistoryRequest(needsHistory ? requestKey : null, historyRevision,
    !needsHistory || request === null ? null : (signal) => loadSeries(hour, request.section, request.where, request.fields, signal))
  const points = useMemo(() => {
    const loaded = history.value === null ? [] : metricHistoryPoints(spec, history.value)
    return loaded.length === 0 ? metric.points : loaded
  }, [history.value, metric, spec])
  const now = readingAt(points, cursor)
  const stats = sparkStats(points)
  const format = (number: number | null) => number === null ? "—" : metricChartValue(number, locale, spec.unit)
  const max = points.reduce((current, point) => point.value !== null && point.value > current ? point.value : current, 0)
  return <button className="spark-row" data-testid={`spark-${spec.id}`} onClick={() => onSelect?.(spec.id)} title={t(spec.help)} type="button">
    <span className="spark-row__label">{t(spec.label)}</span>
    <strong className="spark-row__now" data-warning={highHostCpu(spec.id, now) || undefined}>{format(now)}</strong>
    <span className="spark-row__stats">{stats === null ? "—" : `${format(stats.min)} · ${format(stats.max)} · ${format(stats.mean)}`}</span>
    <span className="spark-row__spark"><SparkCell cursor={cursor} end={hour + 3_600_000_000} hour={hour} max={max} points={points} strokeWidth={2} /></span>
  </button>
}

export function SparkTile({ available, cursor, data, group, historyRevision, hour, locale, onSelect, resource, t }: {
  readonly available: readonly { readonly points: readonly ChartPoint[]; readonly spec: MetricSpec }[]
  readonly cursor: number
  readonly data: HourData
  readonly group: MetricSpec["group"]
  readonly historyRevision: number
  readonly hour: number
  readonly locale: Locale
  readonly onSelect: ((id: string) => void) | undefined
  readonly resource: UseResourceKey
  readonly t: Translate
}) {
  const metrics = available.filter(({ spec }) => spec.group === group)
  return <Tile className="spark-tile" kind="chart" testid={`spark-tile-${group}`} title={t(`use.resource.${resource}`)} t={t}>
    {metrics.length === 0
      ? <p className="tile-empty" role="status">{t("spark.not_recorded")}</p>
      : <>
        <div aria-hidden="true" className="spark-row spark-row--head"><span>{t("spark.metric")}</span><span>{t("spark.now")}</span><span>{t("spark.stats")}</span><span /></div>
        {metrics.map((metric) => <SparkRow cursor={cursor} data={data} historyRevision={historyRevision} hour={hour} key={metric.spec.id} locale={locale} metric={metric} onSelect={onSelect} t={t} />)}
      </>}
  </Tile>
}
