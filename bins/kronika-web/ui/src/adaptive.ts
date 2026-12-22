export const GEOMETRY = {
  hTop: 48,
  hSec: 34,
  hReason: 28,
  g: 8,
  p: 8,
  hTh: 28,
  hCh: 34,
  rRoomy: 30,
  rCompact: 26,
  hShelf: 30,
  hCard: 160,
  wCardMin: 460,
  hTileMin: 148,
  nCols: 2,
  kPoints: 10,
  kMap: 10,
  kMapMax: 64,
  kGroupScreens: 4,
} as const

export interface Viewport {
  width: number
  height: number
}

export interface Template {
  topRow: number
  mid: number
  shelf: boolean
  reason: boolean
}

export interface Geometry {
  hBody: number
  hTblMax: number
  hChartMax: number
  hTblMin: number
  cRoomy: number
  cCompact: number
  kCards: number
  kGroup: number
  kTiles: number
  tall: boolean
}

export const STANDARD_TEMPLATE: Template = { topRow: 196, mid: 230, shelf: true, reason: true }

export function derive(viewport: Viewport, template: Template): Geometry {
  const { hTop, hSec, hReason, g, p, hTh, hCh, rRoomy, rCompact, hShelf, hCard, wCardMin, hTileMin, nCols, kGroupScreens } = GEOMETRY
  const hBody = viewport.height - hTop - 2 * p - hSec - g - (template.reason ? hReason + g : 0)
  const hTblMax = hBody - template.topRow - template.mid - 2 * g - (template.shelf ? hShelf + g : 0)
  const hChartMax = 2 * template.topRow
  const hTblMin = hTh + hCh + 4 * rCompact
  const tall = hTblMax < hTblMin
  const capacityHeight = tall ? 2 * hTblMin : hTblMax
  const cRoomy = Math.max(0, Math.floor((capacityHeight - hTh - hCh) / rRoomy))
  const cCompact = Math.max(0, Math.floor((capacityHeight - hTh - hCh) / rCompact))
  const kCards = Math.min(8, 2 * Math.floor((viewport.width - 2 * p) / wCardMin) * Math.max(1, Math.floor((capacityHeight - hTh) / hCard)))
  const kGroup = kGroupScreens * cCompact
  const hZone = hBody - template.topRow - g - (template.shelf ? hShelf + g : 0)
  const kTiles = Math.floor((hZone + g) / (hTileMin + g)) * nCols

  return { hBody, hTblMax, hChartMax, hTblMin, cRoomy, cCompact, kCards, kGroup, kTiles, tall }
}

export type TableVariant = "empty" | "cards" | "groups" | "fit" | "overflow"
export type TableOverride = "flat" | "cards" | "groups"

export function tableVariant(n: number, g: Geometry, override?: TableOverride): TableVariant {
  if (n === 0) return "empty"
  if (override === "cards") return "cards"
  if (override === "groups") return "groups"
  if (override !== "flat" && n <= g.kCards) return "cards"
  if (override !== "flat" && n >= g.kGroup) return "groups"
  return n <= g.cRoomy ? "fit" : "overflow"
}

export function tableFitHeight(n: number, _g: Geometry): number {
  return GEOMETRY.hTh + GEOMETRY.hCh + n * GEOMETRY.rRoomy
}

export function columnsVariant(widths: readonly number[], wTile: number, hasLens: boolean): "all" | "lens" {
  const width = widths.reduce((total, current) => total + current, 0)
  return width <= wTile - 2 * GEOMETRY.p || !hasLens ? "all" : "lens"
}

export type EventsVariant = "shelf" | "list" | "minutes"

export function eventsVariant(n: number, g: Geometry, override?: EventsVariant): EventsVariant {
  if (override !== undefined) return override
  if (n === 0) return "shelf"
  return n <= g.cRoomy ? "list" : "minutes"
}

export type ChartVariant = "missing" | "points" | "flat" | "line"

export function chartVariant(series: { points: number; min: number | null; max: number | null } | null, override?: ChartVariant): ChartVariant {
  if (override !== undefined) return override
  if (series === null || series.points === 0 || series.min === null || series.max === null) return "missing"
  if (series.points < GEOMETRY.kPoints) return "points"
  if (series.min === series.max) return "flat"
  return "line"
}

export type TilesVariant = "collapsed" | "all" | "shelf"

export function tilesVariant(k: number, u: number, g: Geometry, override?: TilesVariant): { variant: TilesVariant; shelfLine: string | null } {
  if (override !== undefined) {
    return { variant: override, shelfLine: override === "all" && u > 0 ? "not_recorded" : null }
  }
  if (k === 0) return { variant: "collapsed", shelfLine: null }
  if (k <= g.kTiles) return { variant: "all", shelfLine: u > 0 ? "not_recorded" : null }
  return { variant: "shelf", shelfLine: null }
}

export type MapVariant = "empty" | "map" | "top" | "groupsOnly"

export type MapOverride = "groups" | "objects"

export function mapVariant(m: number, override?: MapOverride): MapVariant {
  if (override !== undefined) return override === "groups" ? "groupsOnly" : "map"
  if (m === 0) return "empty"
  if (m <= GEOMETRY.kMap) return "map"
  if (m <= GEOMETRY.kMapMax) return "top"
  return "groupsOnly"
}

export type HourVariant = "empty" | "full" | "partial"

export function hourVariant(minutes: number): HourVariant {
  return minutes === 0 ? "empty" : minutes === 60 ? "full" : "partial"
}

export interface ViewOverrides {
  table?: TableOverride
  events?: EventsVariant
  chart?: ChartVariant
  tiles?: TilesVariant
  map?: MapOverride
  reset?: boolean
}

function oneOf<T extends string>(value: string | null, choices: readonly T[]): T | undefined {
  return choices.find((choice) => choice === value)
}

const TABLE_OVERRIDES = ["flat", "cards", "groups"] as const
const EVENTS_OVERRIDES = ["list", "minutes"] as const
const CHART_OVERRIDES = ["line", "flat", "points"] as const
const TILES_OVERRIDES = ["all", "shelf"] as const
const MAP_OVERRIDES = ["groups", "objects"] as const

export function parseViewOverrides(search: string): ViewOverrides {
  const parameters = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search)
  const overrides: ViewOverrides = {}
  const table = oneOf(parameters.get("view.table"), TABLE_OVERRIDES)
  const events = oneOf(parameters.get("view.events"), EVENTS_OVERRIDES)
  const chart = oneOf(parameters.get("view.chart"), CHART_OVERRIDES)
  const tiles = oneOf(parameters.get("view.tiles"), TILES_OVERRIDES)
  const map = oneOf(parameters.get("view.map"), MAP_OVERRIDES)
  if (table !== undefined) overrides.table = table
  if (events !== undefined) overrides.events = events
  if (chart !== undefined) overrides.chart = chart
  if (tiles !== undefined) overrides.tiles = tiles
  if (map !== undefined) overrides.map = map
  if (parameters.get("view.reset") === "1") overrides.reset = true
  return overrides
}

export function encodeViewOverrides(overrides: ViewOverrides): string {
  const parts: string[] = []
  if (overrides.table !== undefined) parts.push(`view.table=${encodeURIComponent(overrides.table)}`)
  if (overrides.events !== undefined) parts.push(`view.events=${encodeURIComponent(overrides.events)}`)
  if (overrides.chart !== undefined) parts.push(`view.chart=${encodeURIComponent(overrides.chart)}`)
  if (overrides.tiles !== undefined) parts.push(`view.tiles=${encodeURIComponent(overrides.tiles)}`)
  if (overrides.map !== undefined) parts.push(`view.map=${encodeURIComponent(overrides.map)}`)
  if (overrides.reset === true) parts.push("view.reset=1")
  return parts.join("&")
}
