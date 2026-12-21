import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { importModule, registryPlugin } from "./import-module.mjs"

const helpers = await importModule('export { LENS_FIELDS, PROCESS_SUMMARY_FIELDS, PROCESS_SUMMARY_METRICS, PROCESS_USER_FIELDS, processRowLabel, processSummaryFormat, processSummaryOutput, processSummaryPoints, processSummaryReducer, processSummaryUnit, processTableDefaultOrder, processUser, processUserSearch, tableAdaptive, RecordCard, RecordCards, groupsChipOverride, cardsChipOverride } from "../src/process-table.tsx"; export { sticky, stickyOffsets } from "../src/entity-table.tsx"', { plugins: [registryPlugin([])] })
const { LENS_FIELDS } = helpers

test("process lenses keep identity first, lens metrics next, and state last", () => {
  const fields = (lens) => LENS_FIELDS[lens].map(({ id }) => id)
  assert.deepEqual(fields("generic"), [
    "pid", "command", "ppid", "user", "effective_user", "gid", "egid", "num_threads", "tty", "exit_signal", "state",
  ])
  assert.deepEqual(fields("cpu"), [
    "pid", "command", "utime", "stime", "rundelay_ns", "blkdelay_ticks", "nvcsw", "nivcsw",
    "curcpu", "nice", "prio", "rtprio", "policy", "state",
  ])
  assert.deepEqual(fields("memory"), [
    "pid", "command", "rmem_kb", "vmem_kb", "vswap_kb", "minflt", "majflt", "state",
  ])
  assert.deepEqual(fields("disk"), [
    "pid", "command", "read_bytes", "write_bytes", "syscr", "syscw", "rchar", "wchar",
    "cancelled_write_bytes", "blkdelay_ticks", "state",
  ])
  assert.deepEqual(fields("tree"), [
    "user", "pid", "cpu_percent", "mem_percent", "vmem_kb", "rmem_kb", "tty", "process_stat", "starttime", "cpu_time_seconds", "command",
  ])
})

test("process users retain exact numeric identity and honest unresolved fallback", () => {
  const [user, effective] = helpers.PROCESS_USER_FIELDS
  const row = (values) => ({ logicalName: "os_process", ordinal: "1", segmentId: "a", timestamp: 1, typeId: "1100001", values })
  assert.equal(helpers.processUser(row({ uid: 26, user: "postgres" }), user), "postgres")
  assert.equal(helpers.processUser(row({ euid: 9999, effective_user: null }), effective), "9999")
  assert.equal(helpers.processUser(row({ euid: 9999, effective_user: "  " }), effective), "9999")
  assert.equal(helpers.processUserSearch(row({ uid: 26, user: "postgres" }), user), "user:postgres")
  assert.equal(helpers.processUserSearch(row({ euid: 27, effective_user: "postgres worker" }), effective), 'effective_user:"postgres worker"')
  assert.equal(helpers.processUserSearch(row({ euid: 9999, effective_user: null }), effective), null)
  assert.deepEqual(helpers.processTableDefaultOrder("generic"), { column: "pid", descending: false })
  assert.deepEqual(helpers.processTableDefaultOrder("disk"), { column: "read_bytes", descending: true })
})

test("process lenses share the measured identity width contract", () => {
  for (const lens of ["generic", "cpu", "memory", "disk", "tree"]) {
    const columns = LENS_FIELDS[lens]
    assert.equal(columns.find(({ id }) => id === "pid").size, 82, `${lens} PID`)
    assert.equal(columns.find(({ id }) => id === "command").size, lens === "tree" ? 620 : 340, `${lens} Command`)
  }
  for (const lens of ["generic", "cpu", "memory", "disk"]) {
    assert.equal(LENS_FIELDS[lens].find(({ id }) => id === "state").size, 80, `${lens} State`)
  }
  assert.equal(LENS_FIELDS.generic.find(({ id }) => id === "user").size, 88)
  assert.equal(LENS_FIELDS.tree.find(({ id }) => id === "user").size, 88)
  assert.equal(LENS_FIELDS.generic.find(({ id }) => id === "effective_user").size, 114)
  assert.equal(LENS_FIELDS.tree.find(({ id }) => id === "process_stat").size, 62)
  assert.equal(LENS_FIELDS.tree.find(({ id }) => id === "starttime").size, 92)
})

test("process and summarized PostgreSQL section tabs read as one control without a fake splitter", async () => {
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8")
  assert.match(styles, /\.section-bar \{[^}]*background: var\(--color-panel\)[^}]*border: 1px solid var\(--color-line-strong\)/)
  assert.match(styles, /\.section-bar__tabs > button:is\(\[aria-pressed="true"\], \[aria-current="page"\]\) \{[^}]*border-bottom-color: var\(--color-acc\)/)
  assert.doesNotMatch(styles, /^\.section-bar__title \{[^}]*border-left/m)
})

test("Tree row accessibility names the parent and depth without reading connector glyphs", () => {
  const t = (key, slots = {}) => `${key}:${Object.entries(slots).map(([name, stored]) => `${name}=${stored}`).join(",")}`
  const root = { logicalName: "os_process", ordinal: "1", segmentId: "a", timestamp: 1, typeId: "1100001", values: { cmdline: "/sbin/init", pid: 1, process_tree_depth: 0 } }
  const child = { ...root, ordinal: "2", values: { cmdline: "postgres", pid: 22, process_tree_depth: 2, process_tree_parent_pid: 10 } }
  assert.match(helpers.processRowLabel(root, "tree", t), /^process\.tree\.row\.root:command=\/sbin\/init,pid=1/)
  assert.match(helpers.processRowLabel(child, "tree", t), /^process\.tree\.row\.child:.*command=postgres.*depth=2.*parent=10.*pid=22/)
  assert.match(helpers.processRowLabel(child, "cpu", t), /^table\.activate:pid=22/)
})

test("process sticky headers share live offsets and stacking classes with their cells", async () => {
  const offsets = helpers.stickyOffsets([
    { id: "pid", size: 86, sticky: true },
    { id: "command", size: 344, sticky: true },
    { id: "rmem_kb", size: 142, sticky: false },
  ])
  assert.deepEqual([...offsets], [["pid", 0], ["command", 86]])
  const head = helpers.sticky({ sticky: "sticky-pid" }, true).split(" ")
  const body = helpers.sticky({ numeric: true, sticky: "sticky-command" }, false).split(" ")
  for (const name of ["entity-header-cell", "entity-sticky", "sticky-pid", "sticky", "left-0", "z-40"]) assert.ok(head.includes(name), `${name} in ${head}`)
  for (const name of ["entity-cell", "align-right", "entity-sticky", "sticky-command", "sticky", "left-0", "z-[12]"]) assert.ok(body.includes(name), `${name} in ${body}`)
  const source = await readFile(new URL("../src/entity-table.tsx", import.meta.url), "utf8")
  const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8")
  assert.equal(source.match(/left: pinnedLeft\.get\(/g)?.length, 2)
  assert.match(source, /max-\[760px\]:static/)
})

test("all sixteen process aggregate readings use the exact complete-set history projection", async () => {
  assert.deepEqual(helpers.PROCESS_SUMMARY_FIELDS, [
    "processes", "threads", "runnable", "postgresql",
    "user_cores", "system_cores", "run_delay_ms_per_second", "context_switches_per_second",
    "resident_kib", "virtual_kib", "swap_kib", "major_faults_per_second",
    "read_bytes_per_second", "write_bytes_per_second", "read_calls_per_second", "write_calls_per_second",
  ])
  assert.deepEqual(Object.fromEntries(Object.entries(helpers.PROCESS_SUMMARY_METRICS).map(([lens, metrics]) => [lens, metrics.map(({ field }) => field)])), {
    generic: ["processes", "threads", "runnable", "postgresql"],
    cpu: ["user_cores", "system_cores", "run_delay_ms_per_second", "context_switches_per_second"],
    memory: ["resident_kib", "virtual_kib", "swap_kib", "major_faults_per_second"],
    disk: ["read_bytes_per_second", "write_bytes_per_second", "read_calls_per_second", "write_calls_per_second"],
    tree: ["processes", "threads", "runnable", "postgresql"],
  })
  const source = await readFile(new URL("../src/process-table.tsx", import.meta.url), "utf8")
  assert.match(source, /loadSeries\(hour, "os_process_summary", \{\}, PROCESS_SUMMARY_FIELDS, controller\.signal\)/)
  assert.doesNotMatch(source, /summaryMetrics|sum\(rows,|linkedPids.*ProcessSummary/)
})

test("process summary charts preserve absent, null, zero, storage and human units", () => {
  const metric = (field) => Object.values(helpers.PROCESS_SUMMARY_METRICS).flat().find((candidate) => candidate.field === field)
  const row = (segmentId, timestamp, values) => ({ logicalName: "os_process_summary", ordinal: String(timestamp), segmentId, timestamp, typeId: "0", values })
  assert.deepEqual(helpers.processSummaryPoints([
    row("a", 1, {}),
    row("a", 2, { resident_kib: null }),
    row("a", 3, { resident_kib: 0 }),
    row("b", 4, { resident_kib: 2 }),
  ], metric("resident_kib")), [
    { segmentId: "a", timestamp: 2, value: null },
    { segmentId: "a", timestamp: 3, value: 0 },
    { segmentId: "b", timestamp: 4, value: 2048 },
  ])
  const t = (key) => ({ "unit.per_second": "/s", "unit.cores": " cores", "unit.ms_per_second": " ms/s" })[key] ?? key
  assert.equal(helpers.processSummaryOutput(205, metric("processes"), "en", t), "205")
  assert.equal(helpers.processSummaryOutput(1.25, metric("user_cores"), "en", t), "1.25")
  assert.equal(helpers.processSummaryOutput(0.00399, metric("user_cores"), "en", t), "0.004")
  assert.equal(helpers.processSummaryOutput(0, metric("run_delay_ms_per_second"), "en", t), "0 ms/s")
  assert.equal(helpers.processSummaryOutput(1_048_576, metric("read_bytes_per_second"), "en", t), "1 MiB/s")
  assert.equal(helpers.processSummaryOutput(null, metric("threads"), "en", t), "—")
  assert.equal(helpers.processSummaryFormat(metric("resident_kib"), t)(1_048_576, "en"), "1 MiB")
  assert.equal(helpers.processSummaryFormat(metric("read_bytes_per_second"), t)(1_048_576, "en"), "1 MiB/s")
  assert.equal(helpers.processSummaryFormat(metric("processes"), t)(205, "en"), "205")
  assert.equal(helpers.processSummaryFormat(metric("user_cores"), t)(1.25, "en"), "1.25")
  assert.equal(helpers.processSummaryFormat(metric("user_cores"), t)(1.2304, "en"), "1.23")
  assert.equal(helpers.processSummaryFormat(metric("run_delay_ms_per_second"), t)(0, "en"), "0 ms/s")
  assert.equal(helpers.processSummaryUnit(metric("resident_kib"), "en", t), "B")
  assert.equal(helpers.processSummaryUnit(metric("read_bytes_per_second"), "en", t), "B/s")
  assert.equal(helpers.processSummaryUnit(metric("processes"), "en", t), "count")
  assert.equal(helpers.processSummaryUnit(metric("user_cores"), "en", t), "cores")
  assert.equal(helpers.processSummaryUnit(metric("run_delay_ms_per_second"), "en", t), "")
})

test("process summary request states retain rows only within the requested hour", () => {
  const firstHour = 100
  const secondHour = 200
  const rows = [{ logicalName: "os_process_summary", ordinal: "1", segmentId: "a", timestamp: 1, typeId: "0", values: { processes: 719 } }]
  const loading = helpers.processSummaryReducer({ hour: null, history: [], status: "loading" }, { hour: firstHour, type: "loading" })
  const ready = helpers.processSummaryReducer(loading, { hour: firstHour, type: "loaded", rows })
  assert.deepEqual(ready, { hour: firstHour, history: rows, status: "ready" })
  assert.deepEqual(helpers.processSummaryReducer(ready, { hour: firstHour, type: "loading" }), { hour: firstHour, history: rows, status: "loading" })
  assert.deepEqual(helpers.processSummaryReducer(ready, { hour: firstHour, type: "error" }), { hour: firstHour, history: rows, status: "error" })

  const changed = helpers.processSummaryReducer(ready, { hour: secondHour, type: "loading" })
  assert.deepEqual(changed, { hour: secondHour, history: [], status: "loading" })
  assert.deepEqual(helpers.processSummaryReducer(changed, { hour: firstHour, type: "loaded", rows }), changed)
  assert.deepEqual(helpers.processSummaryReducer(changed, { hour: firstHour, type: "error" }), changed)
  const failed = helpers.processSummaryReducer(changed, { hour: secondHour, type: "error" })
  assert.deepEqual(failed, { hour: secondHour, history: [], status: "error" })
  assert.deepEqual(helpers.processSummaryReducer(failed, { hour: secondHour, type: "loaded", rows: [] }), { hour: secondHour, history: [], status: "empty" })
})

test("process lens columns carry table tile groups", () => {
  const fieldGroup = (lens, id) => LENS_FIELDS[lens].find((field) => field.id === id)?.group
  assert.equal(fieldGroup("cpu", "utime"), "col.group.cpu")
  assert.equal(fieldGroup("cpu", "stime"), "col.group.cpu")
  assert.equal(fieldGroup("cpu", "rundelay_ns"), "col.group.wait")
  assert.equal(fieldGroup("cpu", "blkdelay_ticks"), "col.group.wait")
  assert.equal(fieldGroup("cpu", "nvcsw"), "col.group.ctx")
  assert.equal(fieldGroup("cpu", "nivcsw"), "col.group.ctx")
  assert.equal(fieldGroup("cpu", "nice"), "col.group.general")
  assert.equal(fieldGroup("generic", "ppid"), "col.group.general")
  assert.equal(fieldGroup("generic", "effective_user"), "col.group.general")
  assert.equal(fieldGroup("tree", "process_stat"), "col.group.general")
  assert.equal(fieldGroup("tree", "cpu_percent"), "col.group.general")
  assert.equal(fieldGroup("tree", "mem_percent"), "col.group.general")
  assert.equal(fieldGroup("tree", "starttime"), "col.group.general")
  assert.equal(fieldGroup("generic", "num_threads"), "col.group.general")
  assert.equal(fieldGroup("generic", "tty"), "col.group.general")
  assert.equal(fieldGroup("generic", "user"), "col.group.general")
  assert.equal(fieldGroup("tree", "user"), undefined)
  for (const lens of Object.keys(LENS_FIELDS)) for (const id of ["pid", "command", "state"]) assert.equal(fieldGroup(lens, id), undefined)
})

test("the processes table derives fit and overflow from the eligible count and the viewport", async () => {
  const source = await readFile(new URL("../src/process-table.tsx", import.meta.url), "utf8")
  assert.match(source, /const viewport = useLayoutViewport\(\)/)
  assert.match(source, /const geometry = derive\(viewport, STANDARD_TEMPLATE\)/)
  assert.match(source, /const eligibleCount = metadata\?\.eligible \?\? rows\.length/)
  assert.match(source, /const variant = tableVariant\(n, geometry\)/)
  assert.match(source, /rowPx=\{rowPx\}/)
  assert.match(source, /export function tableAdaptive\(n: number, viewport: \{ width: number; height: number \}\)/)
  assert.match(source, /const \{ geometry, variant: autoVariant \} = tableAdaptive\(eligibleCount, viewport\)/)
  assert.match(source, /variant === "fit" \|\| variant === "overflow" \? \(/)
  assert.match(source, /measure=\{t\("reason\.rows", \{ count: eligibleCount \}\)\}/)
  assert.match(source, /threshold=\{String\(geometry\.cRoomy\)\}/)
  const english = await readFile(new URL("../i18n/en.yaml", import.meta.url), "utf8")
  const russian = await readFile(new URL("../i18n/ru.yaml", import.meta.url), "utf8")
  assert.match(english, /^reason\.rows: "\{count\} rows"$/m)
  assert.match(russian, /^reason\.rows: "\{count\} строк"$/m)
})

test("tableAdaptive maps real viewports and row counts to row heights", () => {
  const roomy = helpers.tableAdaptive(7, { width: 1440, height: 900 })
  assert.equal(roomy.variant, "fit")
  assert.equal(roomy.rowPx, 30)
  const crowded = helpers.tableAdaptive(263, { width: 1440, height: 900 })
  assert.equal(crowded.variant, "groups")
  assert.equal(crowded.rowPx, undefined)
  const wide = helpers.tableAdaptive(10, { width: 1920, height: 1080 })
  assert.equal(wide.variant, "fit")
  assert.equal(wide.rowPx, 30)
})

test("the processes table renders record cards and explains groups and overrides", async () => {
  const source = await readFile(new URL("../src/process-table.tsx", import.meta.url), "utf8")
  assert.match(source, /variant === "cards" \? \(/)
  assert.match(source, /<RecordCards/)
  assert.match(source, /data-testid="record-cards"/)
  assert.match(source, /data-testid="record-card"/)
  assert.match(source, /column\.field === "pid" \|\| column\.field === "command"/)
  assert.match(source, /variant === "groups" \? \(/)
  assert.match(source, /threshold=\{String\(geometry\.kGroup\)\}/)
  // Both chip forms (manual and automatic) carry the honest label.
  assert.equal(source.match(/variant=\{t\("view\.groups_map"\)\}/g)?.length, 2)
  assert.match(source, /overrideLabel=\{t\("reason\.override\.table"\)\}/)
  assert.match(source, /onOverride=\{groupsChipOverride\(onViewOverride, false\)\}/)
  assert.match(source, /onOverride=\{groupsChipOverride\(onViewOverride, true\)\}/)
  assert.match(source, /variant=\{t\("view\.cards"\)\}/)
  assert.match(source, /overrideLabel=\{t\("reason\.auto"\)\}/)
})

test("record cards show one article per row with an identity head and lens columns", () => {
  const columns = [
    { field: "pid", label: "col.pid.label", kind: "id", render: (row) => `pid ${row.values.pid}` },
    { field: "command", label: "col.command.label", kind: "command", render: (row) => row.values.command },
    { field: "utime", label: "col.utime.label", kind: "number", render: (row) => row.values.utime === null ? null : `cpu ${row.values.utime}` },
    { field: "state", label: "col.state.label", kind: "state", render: () => null },
  ]
  const row = (pid, utime) => ({ logicalName: "os_process", ordinal: String(pid), segmentId: "a", timestamp: 1, typeId: "1100001", values: { pid, command: `cmd${pid}`, state: "S", utime } })
  const markup = renderToStaticMarkup(createElement(helpers.RecordCards, { columns, onSelect() {}, pattern: "", selectedKey: null, rows: [row(1, 10), row(2, null)], t: (key) => key }))
  assert.equal(markup.match(/data-testid="record-card"/g)?.length, 2)
  assert.match(markup, /<div class="record-card__head"><span>pid 1<\/span><span>cmd1<\/span><\/div>/)
  assert.match(markup, /<dt>col\.utime\.label<\/dt><dd>cpu 10<\/dd>/)
  assert.match(markup, /<dt>col\.utime\.label<\/dt><dd>—<\/dd>/)
  assert.match(markup, /<dt>col\.state\.label<\/dt><dd>—<\/dd>/)
  assert.match(markup, /<div class="record-card__pair"><dt>col\.utime\.label<\/dt><dd>cpu 10<\/dd><\/div>/)
})

test("the groups chip override switches to a flat table and clears back to auto", () => {
  const calls = []
  const spy = (value) => calls.push(value)
  helpers.groupsChipOverride(spy, false)()
  helpers.groupsChipOverride(spy, true)()
  assert.deepEqual(calls, ["flat", undefined])
})

test("the cards chip return-to-auto clears the table override", () => {
  const calls = []
  const spy = (value) => calls.push(value)
  helpers.cardsChipOverride(spy)()
  assert.deepEqual(calls, [undefined])
})

test("record cards select a row by click and by Enter or Space", () => {
  const columns = [
    { field: "pid", label: "col.pid.label", kind: "id", render: (row) => `pid ${row.values.pid}` },
    { field: "command", label: "col.command.label", kind: "command", render: (row) => row.values.command },
  ]
  const row = { logicalName: "os_process", ordinal: "1", segmentId: "a", timestamp: 1, typeId: "1100001", values: { pid: 1, command: "nginx" } }
  const calls = []
  const card = helpers.RecordCard({ columns, onSelect: (selected) => calls.push(selected), row, selected: true, t: (key) => key })
  assert.equal(card.props.role, "button")
  assert.equal(card.props.tabIndex, 0)
  assert.equal(card.props["aria-pressed"], true)
  card.props.onClick()
  assert.deepEqual(calls, [row])
  let prevented = 0
  const preventDefault = () => { prevented++ }
  card.props.onKeyDown({ key: "Enter", preventDefault })
  card.props.onKeyDown({ key: " ", preventDefault })
  assert.equal(prevented, 2)
  assert.deepEqual(calls, [row, row, row])
  card.props.onKeyDown({ key: "a", preventDefault })
  assert.equal(calls.length, 3)
  assert.equal(prevented, 2)
  const idle = helpers.RecordCard({ columns, onSelect() {}, row, selected: false, t: (key) => key })
  assert.equal(idle.props["aria-pressed"], false)
})

test("record cards honour the pattern filter and report the kept count", () => {
  const columns = [
    { field: "pid", label: "col.pid.label", kind: "id", render: (row) => `pid ${row.values.pid}` },
    { field: "command", label: "col.command.label", kind: "command", render: (row) => row.values.command },
  ]
  const row = (pid, command) => ({ logicalName: "os_process", ordinal: String(pid), segmentId: "a", timestamp: 1, typeId: "1100001", values: { pid, command } })
  const filterRows = (rows, pattern) => rows.filter((candidate) => candidate.values.command.includes(pattern))
  // TableFilter uses hooks and cannot render in node tests, so the element tree is inspected directly
  const tree = helpers.RecordCards({
    columns,
    filterRows,
    onPattern() {},
    onSelect() {},
    pattern: "ngi",
    rows: [row(1, "nginx"), row(2, "apache")],
    selectedKey: null,
    t: (key) => key,
  })
  const filters = []
  let cards = 0
  const collect = (element) => {
    if (element == null || typeof element !== "object" || !("props" in element)) return
    if (element.props.kept !== undefined && element.props.total !== undefined) filters.push(element)
    if (element.type === helpers.RecordCard) cards++
    const children = element.props.children
    if (Array.isArray(children)) children.forEach(collect)
    else if (children != null && typeof children === "object" && "props" in children) collect(children)
  }
  collect(tree)
  assert.equal(filters.length, 1)
  assert.equal(filters[0].props.kept, 1)
  assert.equal(filters[0].props.total, 2)
  assert.equal(cards, 1)
})
