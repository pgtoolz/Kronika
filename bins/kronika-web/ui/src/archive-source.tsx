import { Cloud, HardDrive, Layers } from "lucide-react"

import type { ArchiveSourceKind } from "./archive"
import type { Translate } from "./help"

export function ArchiveSourceIcon({ source, size = 13 }: { readonly source: ArchiveSourceKind; readonly size?: number }) {
  const className = source === "remote" ? "text-accent2" : source === "cache" ? "text-ok" : "text-fg3"
  if (source === "remote") return <Cloud aria-hidden="true" className={className} size={size} />
  if (source === "cache") return <Layers aria-hidden="true" className={className} size={size} />
  return <HardDrive aria-hidden="true" className={className} size={size} />
}

export function archiveSourceLabel(t: Translate, source: ArchiveSourceKind): string {
  return t(`archive.source.${source}`)
}

export function ArchiveSourceLegend({ t }: { readonly t: Translate }) {
  return <div aria-label={t("archive.legend")} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg3" data-testid="archive-source-legend">
    {(["local", "cache", "remote"] as const).map((source) => <span className="inline-flex items-center gap-1" key={source} title={t(`archive.source.${source}_hint`)}>
      <ArchiveSourceIcon source={source} />
      <span>{archiveSourceLabel(t, source)}</span>
    </span>)}
  </div>
}
