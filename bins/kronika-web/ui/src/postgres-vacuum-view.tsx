import { useEffect, useMemo, useState } from "react"
import { acceptResponse, loadSeries, loadSnapshot, segmentBoundAt, type DataRow, type HourData, type SegmentBound } from "./api"
import { ActivityFacts } from "./detail-activity"
import { DetailList, DetailRow } from "./detail-list"
import { ProcessFacts } from "./detail-process"
import type { DisplayTimeFormatter } from "./display-time"
import { useDisplayTime } from "./display-time-context"
import { EntityTable, type EntityColumn, type TableOrder } from "./entity-table"
import { LabelHelp, type Translate } from "./help"
import { useHistoryRequest } from "./history-request"
import { InspectorPortal, InspectorRelatedPortal } from "./inspector"
import {
  activityFor,
  asNumber,
  compact,
  humanBytes,
  humanDuration,
  humanPercent,
  identifier,
  measure,
  rawText,
  snapshot,
  value,
  type Locale,
} from "./model"
import { pgColumn, postgresByteColumns, rowKey } from "./postgres-columns"
import { detailTitle, PgDetail } from "./postgres-detail"
import { NO_ROWS } from "./postgres-entity-view"
import { postgresBlockSize, selectedEntity } from "./postgres-history"
import {
  buildVacuumEpisodes,
  delayDelta,
  phaseRisk,
  phaseSpanUs,
  progressSeries,
  sortVacuumEpisodes,
  vacuumAtTimestamp,
  vacuumLayoutHas,
  vacuumLoadShares,
  vacuumProcessLoad,
  type VacuumEpisode,
  type VacuumProcessLoad,
} from "./postgres-vacuum"
import { settingAt } from "./postgres-vitals"
import type { SearchRequestState } from "./search-request"
import { postgresProcessesShared } from "./source-availability"
import type { RelatedNavigation } from "./statement-navigation"

export function VacuumView({ cursor, data, historyRevision, hour, locale, onCursor, onOrder, onPattern, onRelated, onSelectedKey, order, pattern, searchRequest, segments, selectedKey, t }: {
  readonly cursor: number
  readonly data: HourData
  readonly historyRevision: number
  readonly hour: number
  readonly locale: Locale
  readonly onCursor: (timestamp: number) => void
  readonly onOrder: (order: TableOrder | null) => void
  readonly onPattern: (pattern: string) => void
  readonly onRelated: (target: RelatedNavigation) => void
  readonly onSelectedKey: (key: string | null) => void
  readonly order: TableOrder | undefined
  readonly pattern: string
  readonly searchRequest: SearchRequestState
  readonly segments: readonly SegmentBound[]
  readonly selectedKey: string | null
  readonly t: Translate
}) {
  const time = useDisplayTime()
  // Omit fields so each segment returns its own physical layout.
  const hourRows = useHistoryRequest(String(hour), historyRevision,
    (signal) => loadSeries(hour, "pg_stat_progress_vacuum", {}, [], signal))
  const vacuumRequestPhase = hourRows.status === "loading" ? "pending" : hourRows.status
  const allRows = hourRows.value ?? data.sections.pg_stat_progress_vacuum ?? NO_ROWS

  // Missing cadence or clock metadata disables the dependent calculations.
  const [intervalSeconds, setIntervalSeconds] = useState<number | null>(null)
  const [ticksPerSecond, setTicksPerSecond] = useState<number | null>(null)
  const anchorId = segmentBoundAt(segments, cursor)?.id ?? null
  useEffect(() => {
    const bound = segments.find((candidate) => candidate.id === anchorId)
    if (bound === undefined) {
      setIntervalSeconds(null)
      setTicksPerSecond(null)
      return undefined
    }
    const controller = new AbortController()
    acceptResponse(
      loadSnapshot(bound.id, bound.maxTs, [{ fields: ["postgresql_interval_seconds", "clock_ticks_per_sec"], section: "instance_metadata" }], controller.signal),
      controller.signal,
      (loaded) => {
        const metadata = loaded.sections.instance_metadata?.[0] ?? null
        setIntervalSeconds(asNumber(value(metadata, "postgresql_interval_seconds")))
        setTicksPerSecond(asNumber(value(metadata, "clock_ticks_per_sec")))
      },
      () => {
        setIntervalSeconds(null)
        setTicksPerSecond(null)
      },
    )
    return () => controller.abort()
  }, [anchorId, segments])

  const episodes = useMemo(() => buildVacuumEpisodes(allRows, intervalSeconds), [allRows, intervalSeconds])
  const atTs = useMemo(() => vacuumAtTimestamp(allRows, cursor), [allRows, cursor])
  const sorted = useMemo(() => sortVacuumEpisodes(episodes, atTs), [atTs, episodes])
  const displayRows = useMemo(() => sorted.map((episode) => episode.last), [sorted])
  const episodeByKey = useMemo(() => new Map(sorted.map((episode) => [rowKey(episode.last), episode])), [sorted])

  const blockSize = postgresBlockSize(data.sections.pg_settings ?? [], cursor)
  const columns = useMemo(
    () => vacuumColumns(allRows, episodeByKey, atTs, blockSize, time, locale, t),
    [allRows, atTs, blockSize, episodeByKey, locale, t, time],
  )

  const [selected, setSelected] = useState<DataRow | null>(null)
  useEffect(() => {
    setSelected((current) => {
      if (selectedKey === null) return null
      const exact = displayRows.find((row) => rowKey(row) === selectedKey)
      if (exact !== undefined) return exact
      if (vacuumRequestPhase !== "ready" && current !== null) return current
      return current !== null && rowKey(current) === selectedKey
        ? selectedEntity(displayRows, current, "pg_stat_progress_vacuum")
        : null
    })
  }, [displayRows, selectedKey, vacuumRequestPhase])
  const selectedEpisode = selected === null ? undefined : episodeByKey.get(rowKey(selected))
  const joinedActivity = activityFor(selected, data.sections.pg_stat_activity ?? [], cursor)

  const workerCount = useMemo(
    () => snapshot(data.sections.pg_stat_activity ?? [], cursor)
      .filter((row) => rawText(value(row, "backend_type")) === "autovacuum worker").length,
    [cursor, data.sections.pg_stat_activity],
  )
  const workerMax = settingAt(data.sections.pg_settings ?? [], "autovacuum_max_workers", cursor)
  const contentSized = displayRows.length < 10

  return <>
    <div className="tile-head pg-vacuum-head">
      <span className="flex items-center gap-1.5 font-sans text-xs text-fg3">
        {t("pg.vacuum.workers.label")}
        <LabelHelp iconOnly
          helpKey="pg.vacuum.workers.help"
          helpText={intervalSeconds === null ? undefined : `${t("pg.vacuum.workers.help")} ${t("pg.vacuum.cadence", { seconds: compact(intervalSeconds, locale) })}`}
          labelKey="pg.vacuum.workers.label"
          t={t}
        />
        <strong className="font-mono text-xs font-normal tabular-nums text-fg2">{workerMax === null ? String(workerCount) : `${workerCount} / ${workerMax}`}</strong>
      </span>
    </div>
    <div className={`pg-entity-layout grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)]${contentSized ? "" : " pg-entity-fill"}`} data-content-sized={contentSized || undefined}>
      <EntityTable
        columns={columns}
        contentSized={contentSized}
        empty={t("pg.vacuum.empty")}
        label={t("pg.section.vacuum")}
        requestPhase={vacuumRequestPhase}
        locale={locale}
        onOrder={onOrder}
        onPattern={onPattern}
        onSelect={(row) => { setSelected(row); onSelectedKey(rowKey(row)) }}
        order={order}
        pattern={pattern}
        rows={displayRows}
        searchRequest={searchRequest}
        searchSurface="pg_stat_progress_vacuum"
        selectedKey={selected === null ? null : rowKey(selected)}
        t={t}
        testId="pg-vacuum-table"
      />
      {selected !== null && <InspectorPortal identity={`postgres:pg_stat_progress_vacuum:${rowKey(selected)}`} onClose={() => { setSelected(null); onSelectedKey(null) }} title={detailTitle(selected, "pg_stat_progress_vacuum", t)}>
        <PgDetail
          allRows={allRows}
          contexts={data.laneContexts}
          columns={vacuumDetailColumns(selected, blockSize)}
          cursor={cursor}
          historyField="heap_blks_scanned"
          historyRevision={historyRevision}
          hour={hour}
          locale={locale}
          onCursor={onCursor}
          prelude={selectedEpisode === undefined ? undefined : <VacuumEpisodeFacts episode={selectedEpisode} hour={hour} locale={locale} onCursor={onCursor} t={t} />}
          row={selected}
          section="pg_stat_progress_vacuum"
          segments={segments}
          t={t}
        />
        {joinedActivity.row !== null && <InspectorRelatedPortal id="pg_stat_activity" identity={`vacuum:${rowKey(selected)}`} label={t("pg.section.activity")}>
          <ActivityFacts activity={joinedActivity.row} activityTime={joinedActivity.snapshotTime} locale={locale} onRelated={onRelated} t={t} />
        </InspectorRelatedPortal>}
        {selectedEpisode !== undefined && postgresProcessesShared(data.laneContexts, selected.segmentId) && <InspectorRelatedPortal id="os_process" identity={`vacuum:${rowKey(selected)}`} label={t("pg.related.process_tab")}>
          <VacuumProcessTab blockSize={blockSize} cursor={cursor} episode={selectedEpisode} hour={hour} locale={locale} t={t} ticksPerSecond={ticksPerSecond} />
        </InspectorRelatedPortal>}
      </InspectorPortal>}
    </div>
  </>
}

// relid is the fallback identity when the recorded relation name is absent.
// Display it only as part of the relation label, never as a bare OID.
function vacuumRelationLabel(row: DataRow): string {
  const datname = rawText(value(row, "datname")) ?? identifier(value(row, "datid"))
  const schema = rawText(value(row, "schemaname"))
  const relname = rawText(value(row, "relname"))
  return schema !== null && relname !== null
    ? `${datname}.${schema}.${relname}`
    : `${datname} · relid=${identifier(value(row, "relid"))}`
}

function vacuumHeapCell(row: DataRow, field: string, blockSize: number | null, locale: Locale): string {
  const blocks = asNumber(value(row, field))
  if (blocks === null) return "—"
  return blockSize === null ? measure(blocks, locale) : humanBytes(blocks * blockSize, locale)
}

function vacuumHeapBytes(row: DataRow, field: string, blockSize: number | null): number | null {
  const blocks = asNumber(value(row, field))
  return blocks === null || blockSize === null ? null : blocks * blockSize
}

function vacuumScanPercent(row: DataRow): number | null {
  const scanned = asNumber(value(row, "heap_blks_scanned"))
  const total = asNumber(value(row, "heap_blks_total"))
  return scanned === null || total === null || total <= 0 ? null : Math.max(0, Math.min(100, (scanned / total) * 100))
}

const VACUUM_INDEX_PHASES = new Set(["vacuuming indexes", "cleaning up indexes"])

export function vacuumColumns(
  allRows: readonly DataRow[],
  episodes: ReadonlyMap<string, VacuumEpisode>,
  atTs: number | null,
  blockSize: number | null,
  time: DisplayTimeFormatter,
  locale: Locale,
  t: Translate,
): readonly EntityColumn[] {
  const episode = (row: DataRow) => episodes.get(rowKey(row))
  const phaseOf = (row: DataRow) => rawText(value(row, "phase"))
  return [
    {
      field: "vacuum_seen", label: "pg.vacuum.seen.label", help: "pg.vacuum.seen.help", kind: "text", width: 150,
      render: (row) => atTs !== null && row.timestamp === atTs
        ? <span className="vacuum-chip" data-risk="at-sample">{t("pg.vacuum.at_sample")}</span>
        : <span className="text-fg3">{t("pg.vacuum.last_seen", { time: time.timestamp(row.timestamp) })}</span>,
      sortValue: (row) => row.timestamp,
    },
    {
      field: "datname", label: "pg.vacuum.relation.label", help: "pg.vacuum.relation.help", kind: "text", width: 250, sticky: true,
      render: (row) => vacuumRelationLabel(row),
      sortValue: (row) => vacuumRelationLabel(row),
    },
    {
      field: "is_autovacuum", label: "pg.vacuum.kind.label", help: "pg.vacuum.kind.help", kind: "text", width: 104,
      render: (row) => value(row, "is_autovacuum") === true ? t("pg.vacuum.kind.autovacuum") : t("pg.vacuum.kind.manual"),
      sortValue: (row) => value(row, "is_autovacuum") === true,
    },
    {
      field: "phase", label: "pg.vacuum.phase.label", help: "pg.vacuum.phase.help", kind: "text", width: 175,
      render: (row) => {
        const phase = phaseOf(row)
        return phase === null ? "—" : <span className="vacuum-chip" data-risk={phaseRisk(phase)}>{phase}</span>
      },
      sortValue: (row) => phaseOf(row),
    },
    {
      field: "vacuum_in_phase", label: "pg.vacuum.in_phase.label", help: "pg.vacuum.in_phase.help", kind: "text", width: 145,
      render: (row) => {
        const own = episode(row)
        if (own === undefined) return "—"
        const span = phaseSpanUs(own)
        return `${humanDuration(span / 1000, locale)} · ${own.phaseRows.length}`
      },
      sortValue: (row) => {
        const own = episode(row)
        return own === undefined ? 0 : phaseSpanUs(own)
      },
    },
    pgColumn("pid", "id", 80, false, false),
    {
      field: "vacuum_progress", label: "pg.vacuum.progress.label", help: "pg.vacuum.progress.help", kind: "text", width: 130,
      render: (row) => {
        const own = episode(row)
        const percent = vacuumScanPercent(row)
        if (percent === null) return "—"
        return <span className="vacuum-progress-cell" data-risk={phaseRisk(phaseOf(row))}>
          <VacuumProgressSpark series={own === undefined ? [percent] : progressSeries(own)} />
          <strong>{humanPercent(percent, locale)}</strong>
        </span>
      },
      sortValue: (row) => vacuumScanPercent(row),
    },
    {
      field: "heap_blks_scanned", label: "pg.vacuum.heap_size.label", help: "pg.vacuum.heap_size.help", kind: "text", width: 170,
      render: (row) => `${vacuumHeapCell(row, "heap_blks_scanned", blockSize, locale)} / ${vacuumHeapCell(row, "heap_blks_total", blockSize, locale)}`,
      sortValue: (row) => asNumber(value(row, "heap_blks_total")),
    },
    {
      field: "heap_blks_vacuumed", label: "pg.vacuum.heap_vacuumed.label", help: "pg.vacuum.heap_vacuumed.help", kind: "text", width: 130,
      render: (row) => vacuumHeapCell(row, "heap_blks_vacuumed", blockSize, locale),
      sortValue: (row) => asNumber(value(row, "heap_blks_vacuumed")),
    },
    {
      field: "index_vacuum_count", label: "pg.vacuum.cycles.label", help: "pg.vacuum.cycles.help", kind: "text", width: 110,
      render: (row) => {
        const cycles = asNumber(value(row, "index_vacuum_count"))
        if (cycles === null) return "—"
        return cycles > 1
          ? <span className="vacuum-chip" data-risk="heavy">{t("pg.vacuum.cycles.repeat", { count: compact(cycles, locale) })}</span>
          : compact(cycles, locale)
      },
      sortValue: (row) => asNumber(value(row, "index_vacuum_count")),
    },
    ...vacuumLayoutHas(allRows, "indexes_total") ? [{
      field: "indexes_processed", label: "pg.vacuum.index_progress.label", help: "pg.vacuum.index_progress.help", kind: "text", width: 130,
      render: (row: DataRow) => {
        const phase = phaseOf(row)
        const processed = asNumber(value(row, "indexes_processed"))
        const total = asNumber(value(row, "indexes_total"))
        if (processed === null || total === null) return t("common.unavailable")
        return phase !== null && VACUUM_INDEX_PHASES.has(phase) ? `${compact(processed, locale)} / ${compact(total, locale)}` : "—"
      },
      sortValue: (row: DataRow) => asNumber(value(row, "indexes_processed")),
    } satisfies EntityColumn] : [],
    ...vacuumLayoutHas(allRows, "delay_time") ? [{
      field: "delay_time", label: "pg.vacuum.delay.label", help: "pg.vacuum.delay.help", kind: "text", width: 150,
      render: (row: DataRow) => {
        const total = asNumber(value(row, "delay_time"))
        if (total === null) return t("common.unavailable")
        const delta = episode(row) === undefined ? null : delayDelta(episode(row) as VacuumEpisode)
        return delta === null || delta === 0
          ? humanDuration(total, locale)
          : `${humanDuration(total, locale)} · +${humanDuration(delta, locale)}`
      },
      sortValue: (row: DataRow) => asNumber(value(row, "delay_time")),
    } satisfies EntityColumn] : [],
    {
      field: "vacuum_no_movement", label: "pg.vacuum.no_movement.label", help: "pg.vacuum.no_movement.help", kind: "text", width: 165,
      render: (row) => {
        const still = episode(row)?.noMovement ?? null
        return still === null ? "—" : t("pg.vacuum.no_movement.value", { count: still.samples, span: humanDuration(still.spanUs / 1000, locale) })
      },
      sortValue: (row) => episode(row)?.noMovement?.samples ?? 0,
    },
  ]
}

// Layout-absent fields render as N/A.
export function vacuumDetailColumns(row: DataRow, blockSize: number | null): readonly EntityColumn[] {
  const extra = (field: string, kind: NonNullable<EntityColumn["kind"]>): EntityColumn =>
    ({ field, label: `pg.vacuum.${field}.label`, help: `pg.vacuum.${field}.help`, kind, width: 140 })
  return postgresByteColumns([
    pgColumn("pid", "id", 80, false, false),
    { ...extra("datname", "text"), detailValueRole: "machine" },
    extra("is_autovacuum", "boolean"), { ...extra("phase", "text"), detailValueRole: "machine" },
    extra("heap_blks_total", "number"), extra("heap_blks_scanned", "number"), extra("heap_blks_vacuumed", "number"),
    extra("index_vacuum_count", "number"),
    ...row.typeId === "1012004" ? [extra("num_dead_tuples", "number"), extra("max_dead_tuples", "number")] : [
      extra("dead_tuple_bytes", "bytes"), extra("max_dead_tuple_bytes", "bytes"), extra("num_dead_item_ids", "number"),
      extra("indexes_processed", "number"), extra("indexes_total", "number"),
    ],
    ...row.typeId === "1012006" ? [extra("delay_time", "milliseconds")] : [],
  ], blockSize)
}

// Scale progress to the episode's samples, not the full hour.
function VacuumProgressSpark({ series }: { readonly series: readonly number[] }) {
  const width = 64
  const height = 16
  const pad = 2
  const usableWidth = width - 2 * pad
  const usableHeight = height - 2 * pad
  const points = series.map((percent, index) => {
    const x = series.length < 2 ? width / 2 : pad + (index / (series.length - 1)) * usableWidth
    const y = pad + (1 - percent / 100) * usableHeight
    return [x, y] as const
  })
  const path = points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ")
  const last = points[points.length - 1]
  return <svg aria-hidden="true" className="vacuum-progress-spark" preserveAspectRatio="none" viewBox={`0 0 ${width} ${height}`}>
    {points.length > 1
      ? <path d={path} fill="none" strokeWidth={1.4} vectorEffect="non-scaling-stroke" />
      : last !== undefined && <path d={`M${last[0].toFixed(1)} ${last[1].toFixed(1)} l0.01 0`} strokeLinecap="round" strokeWidth={3} vectorEffect="non-scaling-stroke" />}
  </svg>
}

function VacuumEpisodeFacts({ episode, hour, locale, onCursor, t }: {
  readonly episode: VacuumEpisode
  readonly hour: number
  readonly locale: Locale
  readonly onCursor: (timestamp: number) => void
  readonly t: Translate
}) {
  const span = phaseSpanUs(episode)
  const first = episode.rows[0] as DataRow
  return <section className="border-b border-line2 px-2 py-1.5" data-testid="vacuum-episode">
    <svg className="block h-[14px] w-full" preserveAspectRatio="none" viewBox="0 0 1000 10">
      {episode.rows.map((sample) => {
        const x = (sample.timestamp - hour) / 3_600_000_000 * 1000
        return <rect
          className="vacuum-tick cursor-pointer"
          data-risk={phaseRisk(rawText(value(sample, "phase")))}
          height={10}
          key={`${sample.segmentId}:${sample.ordinal}`}
          onClick={() => onCursor(sample.timestamp)}
          width={3}
          x={Math.max(0, Math.min(997, x))}
          y={0}
        />
      })}
    </svg>
    <p className="m-0 mt-1 font-sans text-xs text-fg3">
      {t("pg.vacuum.episode", { count: episode.rows.length, span: humanDuration((episode.last.timestamp - first.timestamp) / 1000, locale) })}
      {" · "}
      {t("pg.vacuum.in_phase.value", { count: episode.phaseRows.length, span: humanDuration(span / 1000, locale) })}
      {episode.noMovement === null ? "" : ` · ${t("pg.vacuum.no_movement.value", { count: episode.noMovement.samples, span: humanDuration(episode.noMovement.spanUs / 1000, locale) })}`}
    </p>
  </section>
}

function VacuumProcessTab({ blockSize, cursor, episode, hour, locale, t, ticksPerSecond }: {
  readonly blockSize: number | null
  readonly cursor: number
  readonly episode: VacuumEpisode
  readonly hour: number
  readonly locale: Locale
  readonly t: Translate
  readonly ticksPerSecond: number | null
}) {
  const pid = asNumber(value(episode.last, "pid"))
  const [rows, setRows] = useState<readonly DataRow[] | null | undefined>(undefined)
  useEffect(() => {
    setRows(undefined)
    if (pid === null) {
      setRows(null)
      return undefined
    }
    const controller = new AbortController()
    acceptResponse(
      loadSeries(hour, "os_process", { pid: String(pid) }, [], controller.signal),
      controller.signal,
      (loaded) => setRows(loaded.filter((row) => row.segmentId === episode.last.segmentId)),
      () => setRows(null),
    )
    return () => controller.abort()
  }, [episode.last.segmentId, hour, pid])
  if (rows === undefined) return <section className="p-3" data-testid="vacuum-process-panel"><p className="m-0 text-sm text-fg4">{t("history.loading")}</p></section>
  if (rows === null || rows.length === 0) return <section className="p-3" data-testid="vacuum-process-panel"><p className="m-0 text-sm text-fg4">{t("pg.related.process_missing")}</p></section>
  const current = snapshot(rows, cursor)[0] ?? null
  const load = vacuumProcessLoad(rows, episode)
  return <section data-testid="vacuum-process-panel">
    {load !== null && <VacuumLoadFacts blockSize={blockSize} episode={episode} load={load} locale={locale} t={t} ticksPerSecond={ticksPerSecond} />}
    <ProcessFacts locale={locale} process={current} processTime={current?.timestamp ?? null} t={t} />
  </section>
}

// Process deltas span the episode endpoints.
// A manual VACUUM backend may include other work in that interval.
function VacuumLoadFacts({ blockSize, episode, load, locale, t, ticksPerSecond }: {
  readonly blockSize: number | null
  readonly episode: VacuumEpisode
  readonly load: VacuumProcessLoad
  readonly locale: Locale
  readonly t: Translate
  readonly ticksPerSecond: number | null
}) {
  const scannedBytes = vacuumHeapBytes(episode.last, "heap_blks_scanned", blockSize)
  const { blockWaitMs, cpuMs, cpuShare, majorFaults, readBytes, readShare, writeBytes } = vacuumLoadShares(load, ticksPerSecond, scannedBytes)
  const nothingRecorded = cpuMs === null && readBytes === null && writeBytes === null && blockWaitMs === null && majorFaults === null
  return <section className="border-b border-line2 px-2 py-1.5" data-testid="vacuum-process-load">
    <span className="mb-1 flex items-center gap-1 font-sans text-xs font-medium text-fg2"><LabelHelp helpKey="pg.vacuum.load.help" labelKey="pg.vacuum.load.label" t={t} /></span>
    {nothingRecorded
      ? <p className="m-0 text-sm text-fg4">{t("pg.vacuum.load.unavailable")}</p>
      : <DetailList>
        {cpuMs !== null && <DetailRow term={<LabelHelp helpKey="pg.vacuum.load.cpu.help" labelKey="pg.vacuum.load.cpu.label" t={t} />}>
          {humanDuration(cpuMs, locale)}{cpuShare === null ? "" : ` · ${humanPercent(cpuShare, locale)}`}
        </DetailRow>}
        {readBytes !== null && <DetailRow term={<LabelHelp helpKey="pg.vacuum.load.read.help" labelKey="pg.vacuum.load.read.label" t={t} />}>
          {humanBytes(readBytes, locale)}{readShare === null ? "" : ` ${t("pg.vacuum.load.read_share", { share: humanPercent(readShare, locale) })}`}
        </DetailRow>}
        {writeBytes !== null && <DetailRow term={<LabelHelp helpKey="pg.vacuum.load.write.help" labelKey="pg.vacuum.load.write.label" t={t} />}>{humanBytes(writeBytes, locale)}</DetailRow>}
        {blockWaitMs !== null && <DetailRow term={<LabelHelp helpKey="pg.vacuum.load.block_wait.help" labelKey="pg.vacuum.load.block_wait.label" t={t} />}>{humanDuration(blockWaitMs, locale)}</DetailRow>}
        {majorFaults !== null && <DetailRow term={<LabelHelp helpKey="pg.vacuum.load.major_faults.help" labelKey="pg.vacuum.load.major_faults.label" t={t} />}>{compact(majorFaults, locale)}</DetailRow>}
      </DetailList>}
  </section>
}
