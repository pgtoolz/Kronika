import { useEffect, useState } from "react"

import { archiveErrorKey, archiveLoadStage, archiveProgressRatio, formatMebibytes, type ArchiveProgress } from "./archive"
import type { Translate } from "./help"
import { humanAge, humanBytes, type Locale } from "./model"

export interface LoadProgress {
  readonly received: number
  readonly startedAt: number
  readonly lastSeconds: number | null
}

const RAIL_CHIPS = 7
const TABLE_COLUMNS = [176, 96, 128, 112, 96, 144, 112, 96] as const
const TABLE_ROWS = 14

// While the hour loads, the workspace paints its own shape — the timeline
// band, a status line with the honest transfer facts, and table rows — so
// arriving data replaces placeholders instead of a modal-looking card.
export function HourSkeleton({ archiveProgress, archiveProgressEnabled = false, locale, onCancel, progress, t }: {
  readonly archiveProgress?: ArchiveProgress | null | undefined
  readonly archiveProgressEnabled?: boolean | undefined
  readonly locale: Locale
  readonly onCancel?: (() => void) | undefined
  readonly progress?: LoadProgress | undefined
  readonly t: Translate
}) {
  const [now, setNow] = useState(() => Date.now() * 1_000)
  const [longWait, setLongWait] = useState(false)
  useEffect(() => {
    if (progress === undefined) return
    const timer = setInterval(() => setNow(Date.now() * 1_000), 500)
    return () => clearInterval(timer)
  }, [progress === undefined]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setLongWait(false)
    const timer = setTimeout(() => setLongWait(true), 700)
    return () => clearTimeout(timer)
  }, [progress?.startedAt])
  const stage = archiveLoadStage(archiveProgress)
  const showArchivePanel = archiveProgressEnabled && longWait
  const stageLabel = stage === "downloading" ? t("archive.stage.downloading")
    : stage === "preparing" ? t("archive.stage.preparing")
      : stage === "offline" ? t("archive.stage.offline")
        : stage === "error" ? t("archive.error.state_error")
          : t("archive.stage.catalog")
  return <div className="flex min-h-0 flex-1 flex-col" data-testid="hour-skeleton">
    <div aria-hidden="true" className="timeline-shell mt-2 flex h-[124px] flex-none flex-col overflow-hidden border-y border-line2 bg-s1">
      <div className="flex h-7 flex-none items-center gap-2 border-b border-line2 px-2">
        {Array.from({ length: RAIL_CHIPS }, (_, index) => <span className="h-3 min-w-0 flex-1 animate-skeleton rounded-[3px] bg-s3 motion-reduce:animate-none" key={index} style={{ animationDelay: `${index * -90}ms` }} />)}
      </div>
      <div className="flex min-h-0 flex-1 px-2 pb-3 pt-2">
        <span className="h-full w-full animate-skeleton rounded-[3px] bg-s2 motion-reduce:animate-none" />
      </div>
    </div>
    <div className="flex min-h-[32px] flex-none flex-wrap items-center gap-2 border-b border-line2 bg-s2 px-2.5 py-1 font-sans text-xs text-fg2">
      <p className="m-0 flex min-w-0 flex-1 flex-wrap items-center gap-2" role="status">
        <span aria-hidden="true" className="loading-ring animate-loading-spin motion-reduce:animate-none h-3 w-3 !mr-0" />
        <span className="font-medium">{t("status.loading")}</span>
        {progress !== undefined && !showArchivePanel && <span className="font-mono tabular-nums text-fg4">{progressDetail(progress, now, locale, t)}</span>}
      </p>
      {onCancel !== undefined && <button className="min-h-7 cursor-pointer rounded-[var(--radius-sm)] border border-line3 bg-s1 px-2.5 font-sans text-xs font-medium text-fg2 hover:bg-s3 hover:text-fg focus-visible:outline-2 focus-visible:outline-accent" data-testid="hour-load-cancel" onClick={onCancel} type="button">{t("archive.cancel")}</button>}
    </div>
    {showArchivePanel && <section aria-label={stageLabel} className="flex-none border-b border-line2 bg-s1 px-3 py-3 font-sans" data-stage={stage} data-testid="archive-load-progress">
      <div className="mx-auto flex max-w-[760px] flex-col gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="m-0 text-sm font-semibold text-fg">{stageLabel}</h2>
          {stage === "downloading" && archiveProgress !== null && archiveProgress !== undefined && (() => {
            const ratio = archiveProgressRatio(archiveProgress)
            return <span className="font-mono text-xs font-medium tabular-nums text-fg2">
              {formatMebibytes(archiveProgress.ready.bytes + archiveProgress.downloading.bytes, locale)}
              {ratio !== null ? ` / ${formatMebibytes(archiveProgress.total.bytes, locale)} · ${Math.floor(ratio * 100)}%` : t("archive.total_unknown_short")}
            </span>
          })()}
        </div>
        {stage === "downloading" && archiveProgress != null && (() => {
          const ratio = archiveProgressRatio(archiveProgress)
          return <>
            <div aria-label={stageLabel} aria-valuemax={ratio === null ? undefined : 100} aria-valuemin={ratio === null ? undefined : 0} aria-valuenow={ratio === null ? undefined : Math.round(ratio * 100)} className="h-2 w-full overflow-hidden rounded-full border border-line2 bg-s3" role="progressbar">
              <div className={`h-full rounded-full ${ratio === null ? "w-full bg-accent-soft" : "bg-accent"}`} style={ratio === null ? undefined : { width: `${ratio * 100}%` }} />
            </div>
            <div className="flex flex-wrap justify-between gap-2 text-xs text-fg2">
              <span>{t("archive.files", { ready: archiveProgress.ready.files, total: archiveProgress.total.files })}</span>
              {ratio === null && <span className="text-fg3">{t("archive.total_unknown")}</span>}
            </div>
          </>
        })()}
        <p className="m-0 text-xs leading-relaxed text-fg2">
          {stage === "catalog" ? t("archive.stage.catalog_detail")
            : stage === "downloading" ? t("archive.stage.downloading_detail")
              : stage === "preparing" ? t("archive.stage.preparing_detail")
                : stage === "offline" ? t("archive.offline_banner")
                  : t(archiveErrorKey(archiveProgress?.archive))}
        </p>
      </div>
    </section>}
    <div aria-hidden="true" className="min-h-0 flex-1 overflow-hidden bg-s1">
      <div className="flex h-head flex-none items-center gap-4 border-b border-line2 px-2">
        {TABLE_COLUMNS.map((width, index) => <span className="h-2.5 flex-none animate-skeleton rounded-[3px] bg-s3 motion-reduce:animate-none" key={index} style={{ width: width * 0.6 }} />)}
      </div>
      {Array.from({ length: TABLE_ROWS }, (_, row) => <div className="flex h-row items-center gap-4 border-b border-line px-2" key={row}>
        {TABLE_COLUMNS.map((width, column) => <span className="h-2 flex-none animate-skeleton rounded-[3px] bg-s3 motion-reduce:animate-none" key={column} style={{ animationDelay: `${row * -90}ms`, width: width * (0.4 + (row * 7 + column * 13) % 40 / 100) }} />)}
      </div>)}
    </div>
  </div>
}

function progressDetail(progress: LoadProgress, now: number, locale: Locale, t: Translate): string {
  const elapsed = humanAge(Math.max(0, (now - progress.startedAt) / 1_000_000), locale)
  const parts = [t("status.loading_received", { bytes: humanBytes(progress.received, locale) }), elapsed]
  if (progress.lastSeconds !== null) parts.push(t("status.loading_last", { age: humanAge(progress.lastSeconds, locale) }))
  return parts.join(" · ")
}
