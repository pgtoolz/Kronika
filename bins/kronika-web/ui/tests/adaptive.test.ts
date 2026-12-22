import assert from "node:assert/strict"
import test from "node:test"

import {
  STANDARD_TEMPLATE,
  chartVariant,
  columnsVariant,
  derive,
  encodeViewOverrides,
  eventsVariant,
  hourVariant,
  mapVariant,
  parseViewOverrides,
  tableFitHeight,
  tableVariant,
  tilesVariant,
  type ViewOverrides,
} from "../src/adaptive.ts"

const roomy = derive({ width: 1440, height: 900 }, STANDARD_TEMPLATE)
const wide = derive({ width: 1920, height: 1080 }, STANDARD_TEMPLATE)
const short = derive({ width: 1366, height: 768 }, STANDARD_TEMPLATE)

test("derive applies the standard geometry formulas", () => {
  assert.deepEqual(roomy, {
    hBody: 758,
    hTblMax: 278,
    hChartMax: 392,
    hTblMin: 166,
    cRoomy: 7,
    cCompact: 8,
    kCards: 6,
    kGroup: 32,
    kTiles: 6,
    tall: false,
  })
  assert.deepEqual(wide, {
    hBody: 938,
    hTblMax: 458,
    hChartMax: 392,
    hTblMin: 166,
    cRoomy: 13,
    cCompact: 15,
    kCards: 8,
    kGroup: 60,
    kTiles: 8,
    tall: false,
  })
  assert.equal(short.hBody, 626)
  assert.equal(short.hTblMax, 146)
  assert.equal(short.tall, true)
  assert.equal(short.cRoomy, 9)
  assert.equal(short.cCompact, 10)
  assert.equal(short.kGroup, 40)
})

test("table variants follow the geometry and explicit overrides", () => {
  assert.equal(tableVariant(0, roomy), "empty")
  assert.equal(tableVariant(2, roomy), "cards")
  assert.equal(tableVariant(5, roomy), "cards")
  assert.equal(tableVariant(7, roomy), "fit")
  assert.equal(tableVariant(20, roomy), "overflow")
  assert.equal(tableVariant(41, roomy), "groups")
  assert.equal(tableVariant(263, roomy), "groups")
  assert.equal(tableVariant(10, wide), "fit")
  assert.equal(tableVariant(30, wide), "overflow")
  assert.equal(tableVariant(100, wide), "groups")
  assert.equal(tableVariant(5, roomy, "flat"), "fit")
  assert.equal(tableVariant(41, roomy, "flat"), "overflow")
  assert.equal(tableVariant(263, roomy, "flat"), "overflow")
  assert.equal(tableVariant(263, roomy, "cards"), "cards")
  assert.equal(tableVariant(5, roomy, "groups"), "groups")
  assert.equal(tableFitHeight(5, roomy), 212)
})

test("events and chart variants use their data thresholds", () => {
  assert.equal(eventsVariant(0, roomy), "shelf")
  assert.equal(eventsVariant(2, roomy), "list")
  assert.equal(eventsVariant(567, roomy), "minutes")
  assert.equal(eventsVariant(2, roomy, "minutes"), "minutes")
  assert.equal(eventsVariant(0, roomy, "list"), "list")
  assert.equal(chartVariant(null), "missing")
  assert.equal(chartVariant(null, "line"), "line")
  assert.equal(chartVariant({ points: 0, min: null, max: null }), "missing")
  assert.equal(chartVariant({ points: 3, min: 0, max: 1 }), "points")
  assert.equal(chartVariant({ points: 10, min: 4, max: 4 }), "flat")
  assert.equal(chartVariant({ points: 10, min: 4, max: 5 }), "line")

  assert.equal(chartVariant({ points: 12, min: null, max: null }), "missing")
  assert.equal(chartVariant({ points: 12, min: null, max: 5 }), "missing")
  assert.equal(chartVariant({ points: 10, min: 4, max: 5 }, "points"), "points")
})

test("tiles, map and hour variants use their recorded counts", () => {
  assert.deepEqual(tilesVariant(4, 5, roomy), { variant: "all", shelfLine: "not_recorded" })
  assert.deepEqual(tilesVariant(4, 0, roomy), { variant: "all", shelfLine: null })
  assert.deepEqual(tilesVariant(0, 5, roomy), { variant: "collapsed", shelfLine: null })
  assert.deepEqual(tilesVariant(0, 5, roomy, "all"), { variant: "all", shelfLine: "not_recorded" })
  assert.deepEqual(tilesVariant(9, 5, roomy), { variant: "shelf", shelfLine: null })
  assert.equal(mapVariant(0), "empty")
  assert.equal(mapVariant(8), "map")
  assert.equal(mapVariant(0, "objects"), "map")
  assert.equal(mapVariant(0, "groups"), "groupsOnly")
  assert.equal(mapVariant(40), "top")
  assert.equal(mapVariant(100), "groupsOnly")
  assert.equal(hourVariant(0), "empty")
  assert.equal(hourVariant(60), "full")
  assert.equal(hourVariant(23), "partial")
})

test("columns variant accounts for tile padding and the lens", () => {
  assert.equal(columnsVariant([1000], 1424, true), "all")
  assert.equal(columnsVariant([1000, 408], 1424, true), "all")
  assert.equal(columnsVariant([2000], 1424, true), "lens")
  assert.equal(columnsVariant([2000], 1424, false), "all")
})

test("view overrides parse, encode and ignore unknown values", () => {
  const overrides: ViewOverrides = {
    table: "groups",
    events: "minutes",
    chart: "line",
    tiles: "all",
    map: "objects",
    reset: true,
  }
  const encoded = encodeViewOverrides(overrides)
  assert.equal(encoded, "view.table=groups&view.events=minutes&view.chart=line&view.tiles=all&view.map=objects&view.reset=1")
  assert.deepEqual(parseViewOverrides(encoded), overrides)
  assert.deepEqual(parseViewOverrides(`?${encoded}`), overrides)
  assert.deepEqual(parseViewOverrides("view.table=bogus&view.events=unknown&view.reset=yes"), {})
  assert.deepEqual(parseViewOverrides("view.table=bogus&view.events=list"), { events: "list" })
  assert.deepEqual(parseViewOverrides(""), {})

  for (const value of ["flat", "cards", "groups"]) assert.deepEqual(parseViewOverrides(`view.table=${value}`), { table: value })
  for (const value of ["list", "minutes"]) assert.deepEqual(parseViewOverrides(`view.events=${value}`), { events: value })
  for (const value of ["line", "flat", "points"]) assert.deepEqual(parseViewOverrides(`view.chart=${value}`), { chart: value })
  for (const value of ["all", "shelf"]) assert.deepEqual(parseViewOverrides(`view.tiles=${value}`), { tiles: value })
  for (const value of ["groups", "objects"]) assert.deepEqual(parseViewOverrides(`view.map=${value}`), { map: value })
  for (const search of ["view.table=fit", "view.table=overflow", "view.events=shelf", "view.chart=missing", "view.tiles=collapsed", "view.map=empty", "view.map=map", "view.map=top", "view.map=groupsOnly"]) assert.deepEqual(parseViewOverrides(search), {})
  assert.equal(mapVariant(100, parseViewOverrides("view.map=groups").map), "groupsOnly")
  assert.equal(mapVariant(0, parseViewOverrides("view.map=objects").map), "map")
  assert.equal(encodeViewOverrides({ reset: false }), "")
})
