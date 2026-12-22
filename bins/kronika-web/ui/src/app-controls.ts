import { useCallback, useEffect, useRef, useState } from "react"
import type { ChartVariant, EventsVariant, MapOverride, TableOverride, TilesVariant, ViewOverrides } from "./adaptive"
import { readAddress, withoutViewReset } from "./address"
import { type ExportRange } from "./export-range"
import { trackOpeners } from "./focus"

export function useViewOverrides() {
  const [viewOverrides, setViewOverrides] = useState<ViewOverrides>(() => withoutViewReset(readAddress(window.location.search).viewOverrides))
  const setViewOverride = useCallback((kind: Exclude<keyof ViewOverrides, "reset">, value: string | undefined) => {
    setViewOverrides((current) => {
      const next: ViewOverrides = { ...current }
      delete next.reset
      if (value === undefined) delete next[kind]
      else if (kind === "table") next.table = value as TableOverride
      else if (kind === "events") next.events = value as EventsVariant
      else if (kind === "chart") next.chart = value as ChartVariant
      else if (kind === "tiles") next.tiles = value as TilesVariant
      else next.map = value as MapOverride
      return next
    })
  }, [])
  return { viewOverrides, setViewOverrides, setViewOverride }
}

export function useAppOverlays() {
  const [helpOpen, setHelpOpen] = useState(false)
  useEffect(() => { document.documentElement.classList.toggle("help-mode", helpOpen) }, [helpOpen])
  const [mcpOpen, setMcpOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [exportRange, setExportRange] = useState<ExportRange | null>(null)
  const exportTrigger = useRef<HTMLButtonElement>(null)
  const mcpTrigger = useRef<HTMLButtonElement>(null)
  const exportActive = useRef(false)
  // WebKit does not always move activeElement when a button is clicked, so
  // the real initiator is tracked from pointer/key interaction as well.
  useEffect(() => trackOpeners(), [])
  const setExportActive = useCallback((active: boolean) => {
    exportActive.current = active
    setExportBusy(active)
  }, [])
  const closeExport = useCallback(() => {
    if (exportActive.current) return
    setExportOpen(false)
    setExportRange(null)
  }, [])
  // The dialog owns focus restoration on every close path, including
  // navigation that closes it without a dismiss gesture.
  const dismissExport = useCallback(() => {
    if (exportActive.current) return
    closeExport()
  }, [closeExport])
  return {
    helpOpen, setHelpOpen, mcpOpen, setMcpOpen, mcpTrigger,
    exportOpen, setExportOpen, exportBusy, exportRange, setExportRange,
    exportTrigger, exportActive, setExportActive, closeExport, dismissExport,
  }
}
