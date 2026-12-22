import { fieldNameForLocator, type Finding, type LanePoint } from "./api"
import { findingOrder, findingSummary, summarizeFindings } from "./finding-presentation"
import type { Translate } from "./help"
import { shareOf } from "./timeline-series"

export const MARKER_CLUSTER_PX = 88
export const FINDING_INTERVAL_US = 5 * 60_000_000

export interface GroupedFinding {
  readonly start: number
  readonly composition: readonly { readonly count: number; readonly kind: Finding["kind"] }[]
  readonly findings: readonly Finding[]
}

export type FindingShape = "circle" | "diamond" | "triangle"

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
