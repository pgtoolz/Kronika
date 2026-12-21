import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { importModule, registryPlugin } from "./import-module.mjs"

const overview = await importModule('export { buildBands } from "../src/postgres-overview.tsx"', {
  plugins: [
    {
      name: "overview-reducer",
      setup(context) {
        context.onLoad({ filter: /\/postgres-overview\.tsx$/ }, async ({ path }) => ({
          contents: `${await readFile(path, "utf8")}\nexport { buildBands }`,
          loader: "tsx",
        }))
      },
    },
    registryPlugin([]),
  ],
})

const START = 1_780_000_000_000_000
const SECOND = 1_000_000

function row(section, seconds, values) {
  const typeId = {
    pg_stat_activity: "1001004",
    pg_stat_database: "1005004",
    pg_stat_progress_vacuum: "1012004",
  }[section]
  return {
    segmentId: "s", logicalName: section, typeId, ordinal: `${seconds}:${values.pid ?? 0}`,
    timestamp: START + seconds * SECOND, values,
  }
}

function vacuumWorkers(activity, database, vacuum) {
  const streams = {
    activity, database, vacuum,
    wal: [], checkpointer: [], bgwriter: [], archiver: [], io: [], walStorage: [],
    prepared: [], settings: [], lifecycle: [],
  }
  const bands = overview.buildBands(streams, [], "en", (key) => key)
  return bands.find((band) => band.key === "horizons").rows.find((metric) => metric.key === "vacuum_workers")
}

test("Overview counts one vacuum worker per adaptive activity snapshot, not per database interval", () => {
  const activity = [0, 10, 15, 25, 35].flatMap((seconds) => [
    row("pg_stat_activity", seconds, { pid: 9, backend_type: "autovacuum worker" }),
    row("pg_stat_activity", seconds, { pid: 10, backend_type: "client backend" }),
  ])
  const database = [0, 30, 60].map((seconds) => row("pg_stat_database", seconds, { datid: 5 }))
  const vacuum = [0.1, 10.1, 15.1, 25.1].map((seconds) => row("pg_stat_progress_vacuum", seconds, {
    pid: 9, is_autovacuum: true,
  }))
  vacuum.push(row("pg_stat_progress_vacuum", 15.1, { pid: 11, is_autovacuum: false }))

  const workers = vacuumWorkers(activity, database, vacuum)
  assert.deepEqual(workers.points.map(({ timestamp, value }) => [(timestamp - START) / SECOND, value]), [
    [0, 1], [10, 1], [15, 1], [25, 1], [35, 0],
  ])
  assert.equal(workers.headline, "1")
})

test("Overview retains vacuum worker counts when all PostgreSQL sources share the old cadence", () => {
  const database = [0, 30, 60].map((seconds) => row("pg_stat_database", seconds, { datid: 5 }))
  const activity = [0.1, 30.1, 60.1].map((seconds) => row("pg_stat_activity", seconds, { pid: 9 }))
  const vacuum = [0.2, 30.2].map((seconds) => row("pg_stat_progress_vacuum", seconds, {
    pid: 9, is_autovacuum: true,
  }))
  assert.deepEqual(vacuumWorkers(activity, database, vacuum).points.map(({ value }) => value), [1, 1, 0])
})

test("Overview bands render as data tiles whose rows share the fixed vital grid", async () => {
  const source = await readFile(new URL("../src/postgres-overview.tsx", import.meta.url), "utf8")
  assert.match(source, /<Tile\n\s+kind="data"\n\s+t=\{t\}\n\s+testid=\{`vitals-band-\$\{band\.key\}`\}/)
  assert.match(source, /data-testid=\{`vital-\$\{row\.key\}`\}/)
  assert.match(source, /className="vital-row w-full cursor-pointer border-0 bg-transparent px-\[9px\] text-left transition-colors hover:bg-s3 aria-expanded:bg-s2"/)
  assert.match(source, /<SparkCell cursor=\{cursor\} end=\{end\} hour=\{hour\} limit=\{row\.limit\} max=\{max\} points=\{row\.points\} second=\{row\.second\} strokeWidth=\{2\} \/>/)
  assert.match(source, /<span className="vital-label">\{t\(`pg\.vitals\.row\.\$\{row\.key\}`\)\}<\/span>/)
  assert.match(source, /<LabelHelp helpKey=\{`pg\.vitals\.row\.\$\{row\.key\}\.help`\} iconOnly labelKey=\{`pg\.vitals\.row\.\$\{row\.key\}`\} t=\{t\} \/>/)
})

test("Overview passport renders as an info tile keeping its chips", async () => {
  const source = await readFile(new URL("../src/postgres-overview.tsx", import.meta.url), "utf8")
  assert.match(source, /<Tile\n\s+className="vitals-passport"\n\s+kind="info"\n\s+t=\{t\}\n\s+testid="vitals-passport"\n\s+title=\{t\("pg\.vitals\.passport"\)\}/)
  assert.match(source, /data-testid="vitals-setting-changes"/)
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8")
  assert.match(css, /\.vitals-passport \{ grid-column: 1 \/ -1;/)
  assert.match(css, /\.vitals-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
})

test("Vital rows lay out on the fixed five-column grid (label · value · stats · sparkline · reading) with a two-line narrow fallback", async () => {
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8")
  assert.match(css, /\.vital-row \{ align-items: center; border-bottom: 1px solid var\(--color-line\); column-gap: 12px; display: grid; grid-template-columns: 220px max-content max-content minmax\(120px, 1fr\) 72px; min-height: 30px; \}/)
  assert.match(css, /\.vital-label \{ color: var\(--color-fg3\); font-size: 12px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/)
  assert.match(css, /\.vital-row:hover \.label-help,/)
  assert.match(css, /@media \(max-width: 760px\) \{ \.vital-row \{ grid-template-columns: minmax\(0, 1fr\) auto; \} \}/)
  assert.doesNotMatch(css, /grid-template-columns: minmax\(140px, min-content\)/)
})
