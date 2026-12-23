import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { importModule } from "./import-module.mjs"
import { readStyles } from "./ui-source.mjs"

const { inspectorPanelForRow, TIMELINE_LANES } = await importModule('export { inspectorPanelForRow, TIMELINE_LANES } from "../src/address.ts"')
const source = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8")

test("row selection keeps the chosen Inspector tab and opens Detail only when closed", () => {
  assert.equal(inspectorPanelForRow(null), "detail")
  for (const panel of ["detail", "chart", "fields", "pg_stat_activity", "os_process"]) {
    assert.equal(inspectorPanelForRow(panel), panel)
  }
  // App uses the shared rule for row selection and never unconditionally forces Detail on row click.
  return source("app.tsx").then((app) => {
    assert.match(app, /const selectProcess = useCallback\(\(row: DataRow\) => \{\s*setSelectedKey\(processKey\(row\)\)\s*setInspectorPanel\(inspectorPanelForRow\)/)
    assert.match(app, /if \(key !== null\) setInspectorPanel\(inspectorPanelForRow\)/)
    assert.doesNotMatch(app, /if \(key !== null\) setInspectorPanel\("detail"\)/)
    return source("inspector.tsx").then((inspector) => {
      assert.match(inspector, /const effectivePanel = panel === "chart" \|\| relatedAvailable/)
    })
  })
})

test("chart header range and cursor marker do not overlap other header content", async () => {
  const timeline = await source("timeline.tsx")
  const styles = await readStyles()
  assert.doesNotMatch(timeline, /left: 346/)
  assert.doesNotMatch(timeline, /className="chart-range" style=/)
  assert.doesNotMatch(timeline, /className="chart-samples" style=/)
  assert.match(timeline, /className="chart-range">\s*<span>min /)
  const clock = timeline.match(/const clock = \(at: number, hover = false\) => \{[\s\S]*?\n  \}/)?.[0] ?? ""
  assert.notEqual(clock, "")
  assert.doesNotMatch(clock, /<time/)
  assert.match(styles, /\.chart-range \{ flex: 0 1 auto; margin-left: auto; text-align: right; \}/)
  assert.doesNotMatch(styles, /--clock-start/)
  // Human-readable lane labels and real device names instead of major:minor on the right.
  assert.match(timeline, /diskDeviceName = diskPoint\?\.device === undefined \? "" : diskPoint\.device\.name/)
  assert.doesNotMatch(timeline, /actions=\{diskTitle \?/)
})

test("SearchHelp modal isolates background and holds focus like other modal dialogs", async () => {
  const tableFilter = await source("table-filter.tsx")
  const searchHelp = tableFilter.match(/function SearchHelp[\s\S]*?\n\}/)?.[0] ?? ""
  assert.match(searchHelp, /isolateBackground\(\[surface\]\)/)
  assert.match(searchHelp, /holdFocus\(\[surface\]/)
  assert.match(searchHelp, /stopHolding\(\)[\s\S]*?release\(\)/)
})

test("hour-load failure settles snapshot state and exposes a working retry path", async () => {
  const app = await source("app.tsx")
  assert.match(app, /if \(error !== null\) \{\s*setSnapshotRequest\(\{ target: snapshotTarget, phase: "missing" \}\)/)
  assert.match(app, /\{error === null && cursorState === "loading"/)
  assert.match(app, /data-testid="state-card-retry"/)
  assert.match(app, /if \(error !== null\) retryLoad\(\); else requestRefresh\(\)/)
  assert.match(app, /automaticRefreshReady\.current = error === null && refreshReady/)
})

test("native popstate without at restores follow-latest without clobbering history entries", async () => {
  const app = await source("app.tsx")
  const popstate = app.match(/const back = \(\) => \{[\s\S]*?window\.addEventListener\("popstate", back\)/)?.[0] ?? ""
  assert.notEqual(popstate, "")
  assert.match(popstate, /skipPopstateKey\.current = stepOf\(/)
  assert.match(app, /if \(stepOf\(destination\) === skipKey\) return/)
  assert.match(app, /drawn\.current === hour && backgroundTimeline !== null/)
  assert.match(popstate, /followsLatest\.current = true[\s\S]*?setCursor\(latestTimelineTimestamp\(backgroundTimeline\)\)/)
})

test("every timeline lane help title resolves to a translated string, not a raw key", () => {
  return Promise.all([
    import("node:fs/promises").then(({ readFile }) => readFile(new URL("../i18n/en.yaml", import.meta.url), "utf8")),
    import("node:fs/promises").then(({ readFile }) => readFile(new URL("../i18n/ru.yaml", import.meta.url), "utf8")),
  ]).then(([en, ru]) => {
    for (const lane of TIMELINE_LANES) {
      const line = `lane.${lane}.help: `
      assert.ok(en.includes(line) || lane === "health" ? en.includes(line) : en.includes(line), `en ${line}`)
      assert.ok(ru.includes(line), `ru ${line}`)
    }
  })
})
