import { useEffect } from "react"
import { acceptResponse, loadSnapshot, resolveLocator, type DataRow, type Finding, type HourData } from "./api"
import { findingProjection } from "./finding-presentation"
import { rowMatchesLocator } from "./locator"

export function useFindingRow(
  data: HourData,
  selectedFinding: Finding | null,
  findingRow: DataRow | null,
  setFindingRow: (row: DataRow | null) => void,
) {
  useEffect(() => {
    if (selectedFinding === null) {
      setFindingRow(null)
      return
    }
    if (findingRow !== null && rowMatchesLocator(findingRow, selectedFinding)) return
    const loaded = resolveLocator(data, selectedFinding)?.row ?? null
    if (loaded !== null) {
      setFindingRow(loaded)
      return
    }
    const fields = findingProjection(selectedFinding)
    if (selectedFinding.typeId === "0" || fields.length === 0) {
      setFindingRow(null)
      return
    }
    setFindingRow(null)
    const controller = new AbortController()
    acceptResponse(loadSnapshot(
      selectedFinding.segmentId,
      selectedFinding.timestamp,
      [{ section: selectedFinding.logicalName, fields, typeId: selectedFinding.typeId }],
      controller.signal,
      undefined,
      { typeId: selectedFinding.typeId, rowOrdinal: selectedFinding.rowOrdinal, fullText: true },
    ), controller.signal, (incoming) => {
      setFindingRow(incoming.sections[selectedFinding.logicalName]?.[0] ?? null)
    })
    return () => controller.abort()
  }, [data, findingRow, selectedFinding])
}
