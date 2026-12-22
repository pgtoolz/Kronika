import { useMemo, useRef } from "react"
import { type DataRow, type HourData } from "./api"
import { contextualRows, type EntityContext } from "./entity-context"
import { asNumber, processKey, snapshot, value, type Lens } from "./model"
import { buildProcessForest } from "./process-tree"
import { postgresProcessesShared } from "./source-availability"

export function useProcessRows({ data, hour, cursor, context, contextRow, lens, selectedKey, companionPending }: {
  readonly data: HourData
  readonly hour: number | null
  readonly cursor: number
  readonly context: EntityContext | null
  readonly contextRow: DataRow | null
  readonly lens: Lens
  readonly selectedKey: string | null
  readonly companionPending: boolean
}) {
  const allProcessRows = useMemo(() => snapshot(data.processes, cursor), [cursor, data.processes])
  const processRows = useMemo(() => contextualRows(allProcessRows, context?.logicalName === "os_process" ? context : null, contextRow), [allProcessRows, context, contextRow])
  const recordedTicksPerSecond = useMemo(() => {
    const metadata = (data.sections.instance_metadata ?? [])[0]
    return metadata === undefined ? null : asNumber(value(metadata, "clock_ticks_per_sec"))
  }, [data.sections])
  const ticksPerSecondCache = useRef<{ readonly hour: number; readonly value: number } | null>(null)
  if (hour !== null && recordedTicksPerSecond !== null) {
    ticksPerSecondCache.current = { hour, value: recordedTicksPerSecond }
  } else if (!companionPending) {
    ticksPerSecondCache.current = null
  }
  const ticksPerSecond = recordedTicksPerSecond
    ?? (companionPending && hour !== null && ticksPerSecondCache.current?.hour === hour ? ticksPerSecondCache.current.value : null)
  const memTotalKb = useMemo(
    () => asNumber(value(snapshot(data.sections.os_meminfo ?? [], cursor)[0] ?? null, "mem_total")),
    [cursor, data.sections.os_meminfo],
  )
  // The forest ignores entity context, so it must not rebuild when context changes.
  const processForest = useMemo(
    () => lens === "tree" ? buildProcessForest(allProcessRows, memTotalKb, ticksPerSecond) : null,
    [allProcessRows, lens, memTotalKb, ticksPerSecond],
  )
  const processTableRows = processForest ?? processRows
  const pgRows = useMemo(() => snapshot(data.activities, cursor), [cursor, data.activities])
  const linkedPids = useMemo(() => new Set(pgRows.flatMap((row) => {
    const pid = asNumber(value(row, "pid"))
    return pid === null || !postgresProcessesShared(data.laneContexts, row.segmentId) ? [] : [`${row.segmentId}:${pid}`]
  })), [data.laneContexts, pgRows])
  const selectedProcess = useMemo(
    () => processTableRows.find((row) => processKey(row) === selectedKey) ?? null,
    [processTableRows, selectedKey],
  )
  return { ticksPerSecond, processTableRows, linkedPids, selectedProcess }
}
