import assert from "node:assert/strict"
import test from "node:test"

import { importModule } from "./import-module.mjs"

const archive = await importModule(`export * from "../src/archive.ts"`)

const HOUR = archive.ARCHIVE_HOUR_MICROS
const base = Date.UTC(2026, 4, 10, 12) * 1_000
const archiveState = (patch = {}) => ({ enabled: true, state: "ready", catalog: "ready", error: null, ...patch })
const progress = (patch = {}) => ({
  from: base,
  to: base + HOUR - 1,
  archive: archiveState(),
  total: { bytes: 100 * 1_048_576, files: 10 },
  ready: { bytes: 20 * 1_048_576, files: 2 },
  downloading: { bytes: 10 * 1_048_576, files: 3 },
  ...patch,
})

test("overlapping hours prefer remote, then cache, then local", () => {
  const ranges = [
    { from: base + 10 * 60_000_000, to: base + HOUR - 1, source: "local" },
    { from: base + 20 * 60_000_000, to: base + HOUR - 1, source: "cache" },
    { from: base + 30 * 60_000_000, to: base + 45 * 60_000_000, source: "remote" },
    { from: base + HOUR, to: base + 2 * HOUR - 1, source: "cache" },
  ]
  const map = archive.hourSourceMap(ranges)
  assert.equal(map.get(base), "remote")
  assert.equal(map.get(base + HOUR), "cache")
  assert.deepEqual([...map.keys()].sort((a, b) => a - b), [base, base + HOUR])

  const adjacent = archive.hourSourceMap([
    { from: base, to: base + HOUR - 1, source: "local" },
    { from: base + HOUR, to: base + 2 * HOUR - 1, source: "remote" },
  ])
  assert.equal(adjacent.get(base), "local")
  assert.equal(adjacent.get(base + HOUR), "remote")
  assert.equal(archive.hourInterval(base).to, base + HOUR - 1)
})

test("archive hours extend the calendar without replacing local hours", () => {
  const firstPass = [base]
  const ranges = [
    { from: base - 2 * HOUR + 5_000_000, to: base - 2 * HOUR + 10_000_000, source: "local" },
    { from: base - HOUR, to: base - 1, source: "remote" },
  ]
  assert.deepEqual(archive.mergeArchiveHours(firstPass, ranges), [base - 2 * HOUR, base - HOUR, base])
  assert.equal(archive.latestSourceHour(ranges), base - HOUR)
})

test("progress includes partial downloads and needs a known total", () => {
  const downloading = progress()
  assert.equal(archive.archiveLoadStage(downloading), "downloading")
  assert.equal(archive.archiveProgressRatio(downloading), 0.3)
  assert.equal(archive.formatMebibytes(1_572_864, "en"), "1.5 MiB")

  const unknown = progress({ total: { bytes: 0, files: 4 } })
  assert.equal(archive.archiveProgressRatio(unknown), null)
  assert.equal(archive.archiveLoadStage(unknown), "downloading")
})

test("archive stages separate catalog wait, preparation, offline and errors", () => {
  assert.equal(archive.archiveLoadStage(null), "catalog")
  assert.equal(archive.archiveLoadStage(progress({ archive: archiveState({ catalog: "waiting", state: "waiting" }) })), "catalog")
  assert.equal(archive.archiveLoadStage(progress({
    total: { bytes: 100, files: 2 },
    ready: { bytes: 100, files: 2 },
    downloading: { bytes: 0, files: 0 },
  })), "preparing")
  assert.equal(archive.archiveLoadStage(progress({ archive: archiveState({ state: "offline" }) })), "offline")
  assert.equal(archive.archiveLoadStage(progress({ archive: archiveState({ state: "error" }) })), "error")
  assert.equal(archive.catalogNotReady(archiveState({ enabled: false, catalog: "waiting" })), false)
  assert.equal(archive.archiveErrorKey(archiveState({ error: "catalog_missing" })), "archive.error.catalog_missing")
  assert.equal(archive.hourInterval(base).from, base)
})

test("archive parsers reject invalid ranges and byte counts", () => {
  const sources = archive.parseArchiveSources({
    record: "archive_sources",
    archive: archiveState(),
    hours: [{ from: base, to: base + HOUR - 1, source: "remote" }],
  })
  assert.equal(sources.hours[0].source, "remote")
  assert.throws(() => archive.parseArchiveSources({ record: "archive_sources", archive: archiveState(), hours: [{ from: 5, to: 2, source: "local" }] }))
  assert.throws(() => archive.parseArchiveProgress({ ...progress(), total: { bytes: -1, files: 1 } }))
  assert.throws(() => archive.parseArchiveProgress({ ...progress(), to: "tomorrow" }))
})
