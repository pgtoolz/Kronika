import { useEffect, useState } from "react"

import { apiFetch } from "./session"

export const ARCHIVE_HOUR_MICROS = 3_600_000_000

export type ArchiveSourceKind = "local" | "cache" | "remote"

export interface ArchiveStatus {
  readonly enabled: boolean
  readonly state: "disabled" | "waiting" | "ready" | "offline" | "error"
  readonly catalog: "disabled" | "waiting" | "refreshing" | "ready" | "stale" | "error"
  readonly error: null | "catalog_missing" | "catalog_unavailable"
}

export interface ArchiveRange {
  readonly from: number
  readonly to: number
  readonly source: ArchiveSourceKind
}

export interface ArchiveSources {
  readonly archive: ArchiveStatus
  readonly hours: readonly ArchiveRange[]
}

export interface ArchiveBytesAndFiles {
  readonly bytes: number
  readonly files: number
}

export interface ArchiveProgress {
  readonly from: number
  readonly to: number
  readonly archive: ArchiveStatus
  readonly total: ArchiveBytesAndFiles
  readonly ready: ArchiveBytesAndFiles
  readonly downloading: ArchiveBytesAndFiles
}

export type ArchiveLoadStage = "catalog" | "downloading" | "preparing" | "offline" | "error"

const SOURCE_PRIORITY: Readonly<Record<ArchiveSourceKind, number>> = { local: 1, cache: 2, remote: 3 }

export function hourInterval(hour: number): { readonly from: number; readonly to: number } {
  return { from: hour, to: hour + ARCHIVE_HOUR_MICROS - 1 }
}

export function hourSourceMap(ranges: readonly ArchiveRange[]): ReadonlyMap<number, ArchiveSourceKind> {
  const result = new Map<number, ArchiveSourceKind>()
  for (const range of ranges) {
    const first = Math.floor(range.from / ARCHIVE_HOUR_MICROS) * ARCHIVE_HOUR_MICROS
    const last = Math.floor(range.to / ARCHIVE_HOUR_MICROS) * ARCHIVE_HOUR_MICROS
    for (let hour = first; hour <= last; hour += ARCHIVE_HOUR_MICROS) {
      const current = result.get(hour)
      if (current === undefined || SOURCE_PRIORITY[range.source] > SOURCE_PRIORITY[current]) result.set(hour, range.source)
    }
  }
  return result
}

export function sourceHours(ranges: readonly ArchiveRange[]): readonly number[] {
  return [...hourSourceMap(ranges).keys()].sort((left, right) => left - right)
}

export function latestSourceHour(ranges: readonly ArchiveRange[]): number | null {
  const hours = sourceHours(ranges)
  return hours.at(-1) ?? null
}

export function mergeArchiveHours(available: readonly number[], ranges: readonly ArchiveRange[]): readonly number[] {
  return [...new Set([...available, ...sourceHours(ranges)])].sort((left, right) => left - right)
}

export function catalogNotReady(archive: ArchiveStatus | undefined): boolean {
  return archive !== undefined && archive.enabled && (archive.catalog === "waiting" || archive.state === "waiting")
}

export function archiveLoadStage(progress: ArchiveProgress | null | undefined): ArchiveLoadStage {
  if (progress?.archive.state === "offline") return "offline"
  if (progress?.archive.state === "error" || progress?.archive.catalog === "error") return "error"
  if (progress == null || catalogNotReady(progress.archive)) return "catalog"
  const { total, ready, downloading } = progress
  if (downloading.files > 0 || downloading.bytes > 0 || (total.bytes > 0 && ready.bytes < total.bytes) || ready.files < total.files) {
    return "downloading"
  }
  return "preparing"
}

export function archiveProgressRatio(progress: ArchiveProgress): number | null {
  if (progress.total.bytes <= 0) return null
  return Math.min(1, Math.max(0, (progress.ready.bytes + progress.downloading.bytes) / progress.total.bytes))
}

export function formatMebibytes(bytes: number, locale: string): string {
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / 1_048_576)} MiB`
}

export function archiveErrorKey(archive: ArchiveStatus | undefined): string {
  if (archive?.error === "catalog_missing") return "archive.error.catalog_missing"
  if (archive?.error === "catalog_unavailable") return "archive.error.catalog_unavailable"
  if (archive?.state === "offline") return "archive.error.offline"
  return "archive.error.state_error"
}

export async function loadArchiveSources(signal: AbortSignal): Promise<ArchiveSources | null> {
  if (KRONIKA_REPORT) return null
  const response = await apiFetch("/api/archive-sources", { headers: { Accept: "application/json" }, cache: "no-store", signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} for /api/archive-sources`)
  return parseArchiveSources(await response.json())
}
export async function loadArchiveProgress(hour: number, signal: AbortSignal): Promise<ArchiveProgress | null> {
  if (KRONIKA_REPORT) return null
  const query = `from=${hour}&to=${hour + ARCHIVE_HOUR_MICROS - 1}`
  const response = await apiFetch(`/api/archive-progress?${query}`, { headers: { Accept: "application/json" }, cache: "no-store", signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} for /api/archive-progress`)
  return parseArchiveProgress(await response.json())
}

export function useArchiveProgress(enabled: boolean, hour: number | null, active: boolean): {
  readonly progress: ArchiveProgress | null
  readonly failed: boolean
} {
  const [state, setState] = useState<{ progress: ArchiveProgress | null; failed: boolean }>({ progress: null, failed: false })
  useEffect(() => {
    setState({ progress: null, failed: false })
    if (!enabled || hour === null || !active) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const progress = await loadArchiveProgress(hour, controller.signal)
        if (controller.signal.aborted) return
        setState({ progress, failed: false })
        timer = setTimeout(() => { void poll() }, 1_500)
      } catch {
        if (!controller.signal.aborted) setState({ progress: null, failed: true })
      }
    }
    void poll()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [enabled, hour, active])
  return state
}

export function parseArchiveSources(value: unknown): ArchiveSources {
  const record = object(value)
  if (record.record !== "archive_sources" || !Array.isArray(record.hours)) throw new Error("invalid archive_sources response")
  return { archive: archiveStatus(record.archive), hours: record.hours.map(archiveRange) }
}

export function parseArchiveProgress(value: unknown): ArchiveProgress {
  const record = object(value)
  const from = safeInteger(record.from)
  const to = safeInteger(record.to)
  if (record.record !== "archive_progress" || from > to) throw new Error("invalid archive_progress response")
  return {
    from,
    to,
    archive: archiveStatus(record.archive),
    total: totals(record.total),
    ready: totals(record.ready),
    downloading: totals(record.downloading),
  }
}

function archiveStatus(value: unknown): ArchiveStatus {
  const item = object(value)
  const state = oneOf(item.state, ["disabled", "waiting", "ready", "offline", "error"] as const)
  const catalog = oneOf(item.catalog, ["disabled", "waiting", "refreshing", "ready", "stale", "error"] as const)
  const error = item.error === null ? null : oneOf(item.error, ["catalog_missing", "catalog_unavailable"] as const)
  if (typeof item.enabled !== "boolean") throw new Error("invalid archive enabled flag")
  return { enabled: item.enabled, state, catalog, error }
}

function archiveRange(value: unknown): ArchiveRange {
  const item = object(value)
  const from = safeInteger(item.from)
  const to = safeInteger(item.to)
  if (from > to) throw new Error("invalid archive range")
  return { from, to, source: oneOf(item.source, ["local", "cache", "remote"] as const) }
}

function totals(value: unknown): ArchiveBytesAndFiles {
  const item = object(value)
  const bytes = safeInteger(item.bytes)
  const files = safeInteger(item.files)
  if (bytes < 0 || files < 0) throw new Error("negative archive totals")
  return { bytes, files }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("expected JSON object")
  return value as Record<string, unknown>
}

function safeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("expected safe integer")
  return value
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T
  throw new Error("unexpected archive enum value")
}
