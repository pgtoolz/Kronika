import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { useDisplayTime } from "./display-time-context"
import type { Translate } from "./help"
import type { Locale } from "./model"
import { sampleAtOrBefore } from "./series-chart"
import { FINDING_INTERVAL_US } from "./timeline-markers"
import { format, laneReading, toRecordedSeries, type TimelineLane } from "./timeline-series"
import { scaleRange, UPlotChart } from "./uplot-chart"

export function Comparison({ cursor, focus, hour, initial, lanes, locale, onClose, onCursor, scaleControl, t, times }: {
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
